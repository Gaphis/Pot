import { downloadOneBotFile, FileLinkExpired, fileUrl } from './files.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { ImageSource,Message,Reply,SenderInfo } from '../../shared/channel.js';
import type { AudioSource } from '../../shared/audio.js';
import { activityText,GroupActivity,type ActivityDecoder } from '../../shared/group-activity.js';
import { decodeActivity } from './activity.js';
import { ForwardSource } from '../../shared/tool-services.js';
import { mediaType } from '../../shared/content.js';
import { attachmentName,attachmentSize,inputFormat,validDocument,type DocumentSource } from '../../shared/documents.js';
import { maxVoiceBytes } from '../../shared/media.js';
import { cardLink,legacyCard,parseCard } from '../qq/parser/cards.js';
import { imageUrl } from '../qq/images.js';

export const account = z.string().regex(/^[1-9]\d*$/).refine(id => Number.isSafeInteger(Number(id)));
export const oneBotMaxPayload=4*1024*1024;
export const settings = z.strictObject({
  url: z.url().refine(value => {
    const url = new URL(value);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    return (url.protocol === 'wss:' || (local && url.protocol === 'ws:'))
      && !url.username && !url.password && !url.search && !url.hash;
  }),
  selfId: account,
  groups: z.array(account),
  friends: z.array(account),
}).refine(c => c.groups.length + c.friends.length > 0);
export type Settings = z.infer<typeof settings>;

const id = z.union([z.int(), z.string().regex(/^-?\d{1,20}$/)]).transform(String);
const segments = z.array(z.object({
  type: z.string(), data: z.record(z.string(), z.unknown()),
})).max(256);
const event = z.object({
  post_type: z.literal('message'),
  message_type: z.enum(['group', 'private']),
  sub_type: z.string().optional(),
  time: z.int().nonnegative(), self_id: id, message_id: id, user_id: id, group_id: id.optional(),
  message: z.union([segments, z.string()]),
  sender:z.object({nickname:z.string().optional(),card:z.string().optional(),
    role:z.enum(['owner','admin','member']).optional()}).optional(),
});

export type OneBotDiagnostic='CQ_STRING';
export type MentionRoute={sender:string; mentioned?:string};
export type DecodeHooks={
  activity?:ActivityDecoder;
  forward?:(key:string)=>(signal:AbortSignal)=>Promise<unknown>;
  diagnostic?:(code:OneBotDiagnostic)=>void;
  route?:(message:Message,target:MentionRoute)=>void;
  images?:ImageSource[];
  audio?:AudioSource[];
  sender?:SenderInfo;
};

function allowed(config: Settings, kind: string, peer: string) {
  if (kind === 'group') return config.groups.includes(peer);
  return kind === 'private' && config.friends.includes(peer);
}

const recallEvent=z.object({
  post_type:z.literal('notice'), notice_type:z.enum(['group_recall','friend_recall']),
  self_id:id, user_id:id, message_id:id, group_id:id.optional(),
});

const fileId=z.union([z.string(),z.int()]).transform(String)
  .pipe(z.string().min(1).max(512).regex(/^[^\p{Cc}\p{Cf}]+$/u));
const fileHash=z.string().min(1).max(512).regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const busId=z.union([z.int().nonnegative(),z.string().regex(/^\d+$/).transform(Number)]).optional();
const fileHandle=Symbol('onebot-file');
type FileHandle={kind:'group'|'private';peer:string;fileId:string;busId?:number;fileHash?:string};

function documentSource(message:string,index:number,kind:'group'|'private',peer:string,data:Record<string,unknown>) {
  const format=inputFormat(attachmentName(data.name,data.file_name,data.file),'file');
  if (!format) return;
  const source:DocumentSource={id:message+'.'+index,format,size:attachmentSize(data.size,data.file_size)};
  const parsed=fileId.safeParse(data.file_id ?? data.id);
  if (parsed.success) {
    source.uploadKey=createHash('sha256').update(parsed.data).digest('hex');
    const handle:FileHandle={kind,peer,fileId:parsed.data};
    if (kind==='group') handle.busId=busId.safeParse(data.busid).data;
    else handle.fileHash=fileHash.safeParse(data.file_hash ?? data.fileHash).data;
    Object.defineProperty(source,fileHandle,{value:handle});
  }
  if (typeof data.url==='string' && data.url) {
    try {
      const url=fileUrl(data.url).href;
      const size=source.size;
      source.load=signal=>downloadOneBotFile(url,size,signal);
      return source;
    } catch { /* Other QQ CDN files require HTTPS. */ }
    try { source.url=imageUrl(data.url).href; return source; }
    catch { /* An independent opaque file ID may still be usable. */ }
  }
  return parsed.success ? source : undefined;
}

export function bindDocument(source:DocumentSource,load:(handle:FileHandle,signal:AbortSignal)=>Promise<Buffer>) {
  const handle=(source as DocumentSource & {[fileHandle]?:FileHandle})[fileHandle];
  if (!handle || source.url) return;
  const direct=source.load;
  if (!direct) {
    source.load=signal=>load(handle,signal);
  } else if (handle.kind==='private') {
    // Retry only the original private FTN link. The replacement goes
    // through the same URL, redirect and size checks without recursion.
    source.load=async signal=>{
      try { return await direct(signal); }
      catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof FileLinkExpired)) throw error;
        return load(handle,signal);
      }
    };
  }
}

const uploadEvent=z.object({
  post_type:z.literal('notice'),notice_type:z.literal('group_upload'),self_id:id,
  group_id:id,user_id:id,time:z.int().nonnegative(),file:z.record(z.string(),z.unknown()),
});

export function decodeUpload(config:Settings,frame:unknown,documents:DocumentSource[]) {
  const event=uploadEvent.safeParse(frame).data;
  if (!event || event.self_id!==config.selfId || event.user_id===config.selfId || !allowed(config,'group',event.group_id)) return;
  const raw=fileId.safeParse(event.file.file_id ?? event.file.id ?? event.file.file);
  if (!raw.success) return;
  const eventId='upload:'+createHash('sha256').update(JSON.stringify([event.user_id,raw.data])).digest('hex').slice(0,16);
  const source=documentSource(eventId,0,'group',event.group_id,event.file);
  if (!source) return;
  documents.push(source);
  return {
    id:eventId,groupId:['ob11',config.selfId,'group',event.group_id].join(':'),userId:event.user_id,
    timestamp:event.time*1000,scopeKind:'group' as const,explicit:false,mentionedBot:false,isSelf:false,text:'',
    attachments:[{id:source.id,kind:'file'}],
  } satisfies Message;
}

export function decodeRecall(config:Settings,frame:unknown) {
  const notice=recallEvent.safeParse(frame).data;
  if (!notice || notice.self_id!==config.selfId) return;
  const group=notice.notice_type==='group_recall';
  const kind=group ? 'group' : 'private';
  const peer=group ? notice.group_id : notice.user_id;
  if (!peer || !allowed(config,kind,peer)) return;
  return {groupId:['ob11',config.selfId,kind,peer].join(':'),messageId:notice.message_id,userId:notice.user_id};
}

export function decode(config: Settings, frame: unknown,documents?:DocumentSource[],hooks?:DecodeHooks): Message | undefined {
  const parsed = event.safeParse(frame);
  if (!parsed.success) return;
  const m = parsed.data;
  const direct = m.message_type === 'private';
  const peer = direct ? m.user_id : m.group_id;
  if (m.self_id !== config.selfId || !peer || !allowed(config, m.message_type, peer)) return;
  if (direct && m.sub_type !== 'friend') return;
  if (m.sub_type === 'anonymous' || m.sub_type === 'notice') return;

  // Structured segments prevent plain text from impersonating @, replies or files.
  const result: Message = {
    id: m.message_id, groupId: ['ob11', m.self_id, m.message_type, peer].join(':'),
    userId: m.user_id, isSelf: m.self_id === m.user_id, timestamp: m.time * 1000,
    scopeKind:direct ? 'private' : 'group', explicit: direct, mentionedBot: false, text: '', attachments: [],
  };
  const display=m.sender?.card?.trim() || m.sender?.nickname?.trim();
  if (display) result.senderName=display.slice(0,96).replace(/[\uD800-\uDBFF]$/u,'');
  if (hooks?.sender) {
    const username=m.sender?.nickname?.trim().slice(0,96);
    const card=!direct && m.sender?.card?.trim().slice(0,96);
    if (username) hooks.sender.username=username;
    if (card) hooks.sender.card=card;
    if (!direct && m.sender?.role) hooks.sender.role=m.sender.role;
  }
  const mentioned=new Set<string>();
  let ambiguousMention=false;
  if (typeof m.message === 'string') {
    if (m.message.includes('[CQ:')) {
      hooks?.diagnostic?.('CQ_STRING');
      return;
    }
    result.text = m.message;
  } else {
    const forwards=m.message.filter(part=>part.type==='forward');
    const key=forwards[0]?.data.id;
    if (forwards.length===1 && typeof key==='string' && /^[\w+/=-]{1,512}$/.test(key) &&
        hooks?.sender && hooks.forward && !result.isSelf) {
      Object.defineProperty(hooks.sender,'forward',{value:new ForwardSource(
        result.groupId,result.userId,result.id,hooks.forward(key))});
    }
    let activity:GroupActivity|undefined;
    let card:ReturnType<typeof parseCard>|undefined;
    let cardText:string|undefined;
    const mediaSegments:Extract<NonNullable<Message['segments']>[number],{assetId:string}>[]=[];
    for (const [index, { type, data }] of m.message.entries()) {
      // A caption is not the complete message when the adapter omitted a
      // segment (music, location, unsupported cards, over-budget media, etc.).
      if ((type!=='text' && type!=='image') || (type==='text' && typeof data.text!=='string') ||
          (type==='image' && result.attachments.length>=32)) result.noRepeat=true;
      if (type === 'text' && typeof data.text === 'string') result.text += data.text;
      if (type === 'at') {
        const target=String(data.qq);
        if (target===config.selfId) result.mentionedBot=true;
        else if (target==='all') {
          ambiguousMention=true;
          result.text+='〔@全体成员〕';
        } else if (account.safeParse(target).success) {
          mentioned.add(target);
          result.text+='〔@群成员〕';
        } else ambiguousMention=true;
      }
      if (type === 'reply') {
        const ref = id.safeParse(data.id);
        if (ref.success) result.replyToId = ref.data;
      }
      if (!direct && !cardText && ['poll','vote','signup','solitaire'].includes(type)) {
        const parsed=(hooks?.activity??decodeActivity)(type,data);
        if (parsed) activity=new GroupActivity(parsed);
        cardText=parsed ? activityText(parsed) : '〔群活动不支持解析〕';
      }
      if (type==='json' && !card && !cardText && typeof data.data==='string') {
        card=legacyCard(data.data,true) ?? parseCard(data.data,'legacy');
        cardText=cardLink(card) ?? (card?.publicSummaryAllowed ? '〔分享卡片〕' : '〔卡片不支持解析〕');
      }
      if (['image', 'record', 'audio', 'video', 'file', 'forward', 'face', 'sticker','mface'].includes(type) && result.attachments.length < 32) {
        const assetId=m.message_id+'.'+index;
        result.attachments.push({id:assetId,kind:type==='mface'?'sticker':type});
        mediaSegments.push({type:mediaType(type==='mface'?'sticker':type),origin:'author',assetId});
        if ((type==='image' || type==='record' || type==='audio') && typeof data.url==='string') {
          try {
            const source={id:assetId,url:imageUrl(data.url).href,size:attachmentSize(data.size,data.file_size)};
            if (type==='image') hooks?.images?.push(source);
            else hooks?.audio?.push(source);
          } catch { /* Never accept local paths or non-QQ media hosts. */ }
        }
        if (type==='file' && documents) {
          const source=documentSource(m.message_id,index,m.message_type,peer,data);
          if (source) documents.push(source);
        }
      }
    }
    if (cardText) {
      const authored=result.text;
      result.text=[authored.trim(),cardText].filter(Boolean).join(' ');
      const body:NonNullable<Message['segments']>=authored.trim() ? [
        {type:'text',origin:'author',previewLength:cardText.length},
        {type:'card',origin:'platform',previewLength:cardText.length,...(card && {card})},
      ] : [{type:'card',origin:'platform',...(card && {card})}];
      if (activity) {
        const segment=body.find(s=>s.type==='card');
        if (segment?.type==='card') segment.activity=activity;
      }
      result.segments=[...body,...mediaSegments];
      result.noRepeat=true;
    }
  }
  if (!direct && !ambiguousMention && mentioned.size===1) result.mentionTarget=true;
  if (hooks?.sender && !direct) {
    if (mentioned.size===1 && !ambiguousMention) hooks.sender.targets=[...mentioned];
    else if (mentioned.size || ambiguousMention) hooks.sender.ambiguousTarget=true;
  }
  if (!result.text.trim() && !result.attachments.length) {
    if (!result.mentionedBot) return;
    result.text = '@';
  }
  hooks?.route?.(result,{sender:m.user_id,...(mentioned.size===1 && !ambiguousMention && {mentioned:[...mentioned][0]})});
  return result;
}

export function encode(config: Settings, reply: Reply,route?:MentionRoute,omitReply=false) {
  const [prefix, self, kind, peer, ...extra] = reply.groupId.split(':');
  if (prefix !== 'ob11' || self !== config.selfId || !kind || !peer || extra.length ||
      !allowed(config, kind, peer)) throw new Error('Unexpected OneBot destination');
  const text = reply.segments.filter(s => s.type === 'text').map(s => s.text).join('\n');
  const file=reply.segments.find(s=>s.type==='document');
  if (file) {
    if (reply.proactive || reply.segments.length!==1 || !validDocument(file)) throw Error('Invalid document');
    return {
      action:kind==='group' ? 'upload_group_file' : 'upload_private_file',
      params:{[kind==='group'?'group_id':'user_id']:Number(peer),name:file.name,file:'base64://'+file.data.toString('base64')},
    };
  }
  const images=reply.segments.filter(s=>s.type==='image');
  const voices=reply.segments.filter(s=>s.type==='voice');
  const voice=voices[0];
  const mentions=reply.segments.filter(s=>s.type==='mention');
  const group = kind === 'group';
  if ((!text.trim() && !images.length && !voice && !mentions.length) ||
      reply.segments.some(s=>s.type==='asset'||s.type==='face'||s.type==='card') ||
      mentions.some(s=>!group || !route?.[s.target]) ||
      voice && (voices.length!==1 || reply.segments.length!==1 || !voice.data.length || voice.data.length>maxVoiceBytes)) {
    throw new Error('Expected supported OneBot segments');
  }
  return {
    action: group ? 'send_group_msg' : 'send_private_msg',
    params: {
      [group ? 'group_id' : 'user_id']: Number(peer),
      message: [
        ...(reply.proactive || omitReply ? [] : [{ type: 'reply', data: { id: reply.replyToId } }]),
        ...mentions.map(({target})=>({type:'at',data:{qq:route![target]}})),
        ...(text.trim() ? [{ type: 'text', data: { text } }] : []),
        ...images.map(({data,sticker})=>({type:'image',data:{file:'base64://'+data.toString('base64'),
          ...(sticker && {subType:1,summary:'[动画表情]'})}})),
        ...(voice ? [{type:'record',data:{file:'base64://'+voice.data.toString('base64')}}] : []),
      ],
    },
  };
}
