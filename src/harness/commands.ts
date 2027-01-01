import { cleanShareLinks } from '../shared/urls.js';
import { userText } from '../shared/content.js';
import { maskMentions, redactCredentials } from '../shared/sensitive-text.js';
import { maxEmbeddedText } from '../shared/channel.js';
import type { DrawingRequest } from '../shared/drawing.js';
import type { Message, Segment } from './contracts.js';
import type { ModelExecutor } from './models/executor.js';
import type {SchedulePort} from './ports.js';

export type CommandName = 'model' | 'status' | 'help' | 'draw' | 'update' | 'tasks' | 'tool' | 'usage';
export interface Command { name:CommandName; argument:string }
export interface PersonalityPermit {
  valid():boolean;
  apply(request:string,signal:AbortSignal):Promise<{text:string;restart?:()=>void}>;
}
export type { DrawingRequest } from '../shared/drawing.js';
export interface DrawAccess {
  reference?:string;
  referenceKind?:'current'|'quote'|'missing'|'multiple';
  loadReference?:(signal:AbortSignal)=>Promise<Buffer|undefined>;
  register(token:string):boolean;
  registered():boolean;
}

// Only call on regular messages. A copied/quoted credential is never a
// registration, and must not become profile evidence or model input.
export function redactPrivateText(s:string) {
  return s.replace(/\/draw\s+auth\b[^\r\n]*/gi,'/draw auth 〔已隐藏〕')
    .replace(/\/update\s+personality\b[\s\S]*/i,'/update personality 〔已隐藏〕');
}

// The command parser runs first so an actual registration can consume
// its token. All regular chat paths, including quotes and bot history,
// share the same redaction before a conversation is indexed or repeated.
export function redactConversation(message:Message, keepProfileSyntax=false) {
  const clean=(value:string)=>redactCredentials(cleanShareLinks(redactPrivateText(value)));
  const outer=clean(message.text);
  const text=keepProfileSyntax ? outer : maskMentions(outer);
  if (text!==message.text) message.noRepeat=true;
  message.text=text;
  if (message.senderName) message.senderName=maskMentions(redactCredentials(message.senderName)).slice(0,96);
  for (const row of message.embedded ?? []) {
    row.text=maskMentions(clean(row.text));
    if (row.text.length>maxEmbeddedText) {
      row.text=row.text.slice(0,maxEmbeddedText).replace(/[\uD800-\uDBFF]$/,'');
      message.clipped=true;
    }
    if (row.sender) row.sender=maskMentions(redactCredentials(row.sender)).slice(0,96);
  }
  for (const asset of message.attachments ?? []) {
    if (asset.description) asset.description=maskMentions(clean(asset.description)).slice(0,480);
  }
}

type CommandInput=Pick<Message,'text'|'mentionedBot'|'segments'|'embedded'>;

// Reserve slash-prefixed user input before any conversation processing.
// Mixed and parallel content may suppress a turn, never authorize a command.
export function routeCommand(message:CommandInput):Command|'ignored'|undefined {
  const body=message.segments?.find(s=>!s.path && !('assetId' in s));
  const executable=!body || (body.origin==='author' && !('previewLength' in body && body.previewLength) &&
    (body.type==='text' || body.type==='quote'));
  let text=(executable ? message.text : userText(message)).trim();
  if (message.mentionedBot) {
    text=text.replace(/^<@!?[a-zA-Z0-9_-]+>\s*/,'')
      .replace(/\s*<@!?[a-zA-Z0-9_-]+>$/,'')
      .replace(/^[@＠]\s*(?=\/)/,'').trim();
  }
  if (!text.startsWith('/')) return;
  if (!executable) return 'ignored';
  const slash=/^\/(model|status|help|draw|update|tasks|tool|usage)(?:\s+([\s\S]*))?$/i.exec(text);
  return slash ? {name:slash[1]!.toLowerCase() as CommandName, argument:slash[2]?.trim() ?? ''} : 'ignored';
}

export function parseCommand(message:CommandInput):Command|undefined {
  const command=routeCommand(message);
  return command==='ignored' ? undefined : command;
}

interface CommandContext {
  models:Pick<ModelExecutor,'ready'|'availableModels'>;
  onlineSince:number;
  toolStatus?:()=>string;
  usage?:()=>Promise<Segment[]>;
  drawingConfigured:boolean;
  drawingHelp?:string;
  endpoints:string[];
  drawAccess?:DrawAccess;
  schedules?:SchedulePort;
}

const reply=(text:string):Segment[]=>[{type:'text',text}];

export async function executeCommand(command:Command, message:Message, ctx:CommandContext,
    signal:AbortSignal):Promise<Segment[]|DrawingRequest> {
  signal.throwIfAborted();
  const {name,argument}=command;
  // Mutation is available only through an explicit controller permit.
  if(name==='update')return [];
  if(name==='tasks'){
    if(!ctx.schedules)return reply('当前未开启定时任务。');
    if(!argument || /^list$/i.test(argument))
      return reply(ctx.schedules.execute(message,{action:'list',source:0}));
    const op=/^(cancel|result)\s+#?([a-f0-9]{10})$/i.exec(argument);
    if(!op || message.clipped)return reply('用法 /tasks、/tasks result 编号、/tasks cancel 编号');
    return reply(ctx.schedules.execute(message,{action:op[1]!.toLowerCase() as 'cancel'|'result',id:op[2]!,source:0}));
  }
  if (name!=='draw' && argument && !(name==='tool' && argument.toLowerCase()==='status')) {
    return reply(name==='model'?'用 /model 查看当前模型。聊天指令不能切换模型。':'用法 /'+name);
  }
  switch(name) {
    case 'usage': return ctx.usage?.() ?? reply('当前没有可查询的群用量记录。');
    case 'model': {
      const {current,names}=await ctx.models.availableModels(signal);
      return reply(['模型列表：',...names.map(id=>id===current?id+' √':id)].join('\n'));
    }
    case 'tool': return reply(ctx.toolStatus?.() ?? '当前没有可查询的工具。');
    case 'status': {
      const elapsed=Math.max(0,Math.floor((Date.now()-ctx.onlineSince)/1000));
      const duration=[Math.floor(elapsed/3600),Math.floor(elapsed/60)%60,elapsed%60]
        .map(n=>String(n).padStart(2,'0')).join(':');
      return reply('在线时长 '+duration+'\n状态 '+(ctx.models.ready?'可用':'不可用'));
    }
    case 'help':
      return reply('/model 查看模型列表\n/status 查看在线时长和可用状态\n/tool 查看当前会话的能力和状态\n/usage 查看本群 Token 用量\n/draw 提示词（引用一张图可改图）\n/draw #模型 宽x高 提示词（需注册）'+
        (ctx.drawingHelp??'')+
        '\n/draw result 领取本会话未确认送达的成图（最多保留一小时）'+
        '\n/draw auth Token 注册绘图权限'+(ctx.endpoints.length?'\n指定模型 '+ctx.endpoints.join('、'):'')+(ctx.drawingConfigured?'':'\n绘图服务未配置')+
        '\n/update personality 新人设或修改要求（需本机授权，保存后自动重启）'+
        (ctx.schedules?'\n可以说“十分钟后提醒我喝水”或“每天早上八点查天气并发摘要”。也可以直接说“取消刚才的提醒”。':''));
    case 'draw': {
      // Registration failures are terminal. Never forward the token to the
      // drawing provider or fall back to ordinary chat.
      if (/^auth(?:\s|$)/i.test(argument)) {
        const token=/^auth[ \t]+([^\s\p{C}]{1,256})$/iu.exec(argument)?.[1];
        if (!token || message.clipped || !ctx.drawAccess) return [];
        try {
          return ctx.drawAccess.register(token) ? reply('注册成功') : [];
        } catch {
          return [];
        }
      }
      let prompt=argument;
      let model:string|undefined;
      if (argument.startsWith('#')) {
        const match=/^#([^#\s\p{C}]{1,128})\s+([\s\S]+)$/u.exec(argument);
        if (!match) return reply('用法 /draw #模型 宽x高 提示词');
        if (!ctx.drawAccess?.registered()) return reply('指定绘图模型需要先注册。');
        model=match[1]!.toLowerCase();
        prompt=match[2]!.trim();
      }
      if (!prompt) return reply('用法 /draw 提示词 或 /draw #模型 宽x高 提示词');
      return {groupId:message.groupId,userId:message.userId,messageId:message.id,prompt,...(model && {model})};
    }
  }
}
