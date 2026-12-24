import {z} from 'zod';
import {BridgeError,maxMentionRequests} from '../bridge/protocol.js';
import type {Config,Message} from './contracts.js';
import {GateHistory} from './gate-history.js';
import {boundedText} from './gate-summary.js';
import type {ModelRouter} from './models.js';
import {Scheduler} from './scheduler.js';

export const mentionContextTokens=256000;
const analysis=z.strictObject({
  summary:z.string().trim().max(800),
  sourceIds:z.array(z.string().max(64)).max(8),
});
export type MentionContext =
  | {mode:'analyzed';summary:string;sourceIds:string[]}
  | {mode:'fallback';messages:{id:string;userId?:string;text:string;replyToId?:string;isSelf?:boolean}[]};

export function parseAnalysis(text:string,recentIds:string[]):MentionContext {
  const result=analysis.safeParse(JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,''))).data;
  if(!result || !!result.summary!==!!result.sourceIds.length ||
      result.sourceIds.some(id=>!recentIds.includes(id))){
    throw new BridgeError('MENTION_RESULT','Invalid mention analysis.');
  }
  return {mode:'analyzed',summary:result.summary,sourceIds:[...new Set(result.sourceIds)]};
}

// One reusable, separately compacted session per bot and group. The model
// sees a stable prefix ending at the @, even when later turns overtake it.
export class MentionAgent {
  readonly histories=new Map<string,GateHistory>();
  readonly scheduler=new Scheduler(undefined,maxMentionRequests);
  constructor(private readonly models:Pick<ModelRouter,'roleReady'|'extractMention'>,private readonly config:Config,
    private readonly open?:(group:string)=>GateHistory,
    private readonly report?:(group:string,mode:MentionContext['mode'],count:number)=>void) {}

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

  start(message:Message,allowed:()=>boolean){
    const group=message.groupId;
    const history=this.histories.get(group);
    if(!history || !allowed())return;
    const recent=history.preceding(message,this.config.recentMessages);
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
    const ready=(value:MentionContext)=>{
      pending.value=value;
      this.report?.(group,value.mode,value.mode==='analyzed'?value.sourceIds.length:value.messages.length);
      pending.resume?.();
    };
    if(this.scheduler.pendingCount>=32 || !this.models.roleReady('mention')){
      ready(fallback());
      return pending;
    }
    const id=this.scheduler.enqueue('direct',group,[message.id],async signal=>{
      if(!allowed())return 'skipped';
      let result:MentionContext;
      try {
        result=await this.models.extractMention(history,message,ids,signal);
      } catch {
        signal.throwIfAborted();
        result=fallback();
      }
      signal.throwIfAborted();
      if(!allowed() || history!==this.histories.get(group))return 'skipped';
      ready(result);
      return 'observed';
    });
    pending.cancel=()=>{this.scheduler.cancel(id);};
    return pending;
  }
}
