import {z} from 'zod';
import { BridgeError } from '../shared/errors.js';
import { maxMentionRequests } from '../shared/model-contract.js';
import type {Config,Message} from './contracts.js';
import {GateHistory,shortId} from './gate-history.js';
import {boundedText} from './gate-summary.js';
import {Scheduler} from './scheduler.js';

export const mentionContextTokens=256000;
const summary = z.string().trim().max(800);
const analysis = z.union([
  z.strictObject({summary, sourceIndexes:z.array(z.int().nonnegative()).max(8)}),
  // Continue to accept exact IDs from an existing session.
  z.strictObject({summary, sourceIds:z.array(z.string().max(64)).max(8)}),
]);
export type MentionContext =
  | {mode:'analyzed';summary:string;sourceIds:string[]}
  | {mode:'fallback';messages:{id:string;userId?:string;text:string;replyToId?:string;isSelf?:boolean}[]};

interface MentionModel {
  roleReady(role:'mention'):boolean;
  extractMention(history:GateHistory,message:Message,ids:string[],signal:AbortSignal,triggers:Message[]):Promise<MentionContext>;
}

export function parseAnalysis(text:string,recentIds:string[]):MentionContext {
  let raw: unknown;
  try { raw = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,'')); }
  catch { throw new BridgeError('MENTION_JSON','Invalid mention response.'); }
  const result = analysis.safeParse(raw).data;
  if (!result) throw new BridgeError('MENTION_RESULT','Invalid mention analysis.');
  const ids = 'sourceIds' in result ? result.sourceIds : result.sourceIndexes.map(index => recentIds[index]);
  if (!!result.summary !== !!ids.length || !ids.every((id):id is string => !!id && recentIds.includes(id)))
    throw new BridgeError('MENTION_SOURCE','Invalid mention sources.');
  return {mode:'analyzed',summary:result.summary,sourceIds:[...new Set(ids)]};
}

// One reusable, separately compacted session per bot and group. The model
// sees a stable prefix ending at the @, even when later turns overtake it.
export class MentionAgent {
  readonly histories=new Map<string,GateHistory>();
  readonly scheduler=new Scheduler(undefined,maxMentionRequests);
  constructor(private readonly models:MentionModel,private readonly config:Config,
    private readonly open?:(group:string)=>GateHistory,
    private readonly report?:(group:string,mode:MentionContext['mode'],count:number,reason?:string)=>void) {}

  observe(message:Message,gate:GateHistory){
    if(!this.config.recentMessages)return;
    let history=this.histories.get(message.groupId);
    if(!history){
      history=this.open?.(message.groupId)??new GateHistory('mention');
      history.seed(gate);
      this.histories.set(message.groupId,history);
    }
    history.append(message);
  }

  start(message:Message,allowed:()=>boolean, triggers:Message[]=[message]){
    const group=message.groupId;
    const history=this.histories.get(group);
    if(!history || !allowed())return;
    const triggerIds = new Set(triggers.map(m=>shortId(m.id,group)));
    const recent=history.preceding(message,this.config.recentMessages + triggers.length - 1)
      .filter(m=>!triggerIds.has(m.id)).slice(-this.config.recentMessages);
    if(!recent.length)return;
    const ids=recent.map(m=>m.id);
    const fallback=():MentionContext=>{
      const budget=Math.min(4800,this.config.maxContextChars);
      const messages=recent.slice(-Math.min(10,Math.max(1,Math.floor(budget/300))));
      const share=Math.max(80,Math.floor(budget/messages.length)-100);
      return {mode:'fallback',messages:messages.map(m=>({
        id:m.id,userId:m.userId,replyToId:m.replyToId,isSelf:m.isSelf,
        text:boundedText([m.text,...(m.attachments??[]).map(a=>a.description)].filter(Boolean).join(' '),share),
      }))};
    };
    const pending:{value?:MentionContext;resume?:()=>void;cancel?:()=>void}={};
    const ready=(value:MentionContext,reason?:string)=>{
      pending.value=value;
      this.report?.(group,value.mode,value.mode==='analyzed'?value.sourceIds.length:value.messages.length,reason);
      pending.resume?.();
    };
    if(this.scheduler.pendingCount>=32 || !this.models.roleReady('mention')){
      ready(fallback(),this.scheduler.pendingCount>=32?'队列繁忙':'模型未就绪');
      return pending;
    }
    const id=this.scheduler.enqueue('direct',group,triggers.map(t=>t.id),async signal=>{
      if(!allowed())return 'skipped';
      let result:MentionContext;
      let reason:string|undefined;
      try {
        result=await this.models.extractMention(history,message,ids,signal,triggers);
      } catch (error) {
        signal.throwIfAborted();
        const code = error instanceof BridgeError ? error.code : '';
        const labels:Record<string,string> = {
          MENTION_JSON:'返回内容不是 JSON', MENTION_RESULT:'返回结构不符', MENTION_SOURCE:'引用不匹配',
          TIMEOUT:'请求超时', INCOMPLETE:'输出被截断', BUSY:'模型繁忙', RATE_LIMITED:'服务限流',
        };
        reason=Object.hasOwn(labels,code) ? labels[code] : '模型调用失败';
        result=fallback();
      }
      signal.throwIfAborted();
      if(!allowed() || history!==this.histories.get(group))return 'skipped';
      ready(result,reason);
      return 'observed';
    });
    pending.cancel=()=>{this.scheduler.cancel(id);};
    return pending;
  }
}
