import { isModelUnavailable } from './models/failures.js';
import { BridgeError, ImageUploadRejected } from '../shared/errors.js';
import { maxBackgroundRequests } from '../shared/model-contract.js';
import type { Message, Segment, VoiceProvider } from './contracts.js';
import { Scheduler, type Outcome, type Task } from './scheduler.js';
import { passiveUntil } from './qq-reply.js';
import type { WebProgress } from './web.js';
import type { PreparedReply } from './tools.js';
import type { LookupUpdates } from './chat/lookup-updates.js';

const speech = Symbol('speech');
const maxSpeechJobs = 3;
const stages = {
  voice:'合成语音',acknowledging:'正在发回执',queued:'排队中',image:'核对原图',memory:'查找聊天记忆',
  search:'搜索来源',fetch:'读取网页',summary:'总结网页',asset:'处理附件',
  personality:'更新人设',writing:'整理回复',sending:'发送结果',
};
type Stage = keyof typeof stages;
export type Progress = (stage:Stage, web?:WebProgress)=>void;
type Job = {
  groupId:string;userId:string;name:string;stage:Stage;web?:WebProgress;
  started:number;updated:number;
  lookup?:{updates:LookupUpdates;source:string;id?:string;cancelled:boolean;allowed:()=>boolean};
};
interface Assignment {
  updates?:LookupUpdates;
  message:Message;
  sourceIds:string[];
  name:string;
  acknowledgement:string;
  allowed:()=>boolean;
  send:(segments:Segment[],signal:AbortSignal,sequence?:1|2,replyToId?:string,beforeDelivery?:()=>void)=>Promise<void>;
  run:(signal:AbortSignal,progress:Progress)=>Promise<Segment[] | PreparedReply>;
  settled?:()=>void;
}

const text=(value:string):Segment[]=>[{type:'text',text:value}];

// Admission only holds the foreground until the acknowledgement is confirmed.
// The scheduler owns cancellation from then on, including jobs still queued.
export class Delegations {
  readonly scheduler:Scheduler;
  private readonly jobs=new Set<Job>();
  private readonly latest=new Map<string,string>();
  constructor(notify?:(task:Task)=>void,private readonly changed:()=>void=()=>{}) {
    this.scheduler=new Scheduler(task=>notify?.({...task,id:'background-'+task.id}),maxBackgroundRequests);
  }

  snapshot(label:(groupId:string)=>string) {
    return Array.from(this.jobs,job=>({
      group:label(job.groupId),name:job.name,stage:stages[job.stage],web:job.web,
      started:job.started,updated:job.updated,
    }));
  }

  current({groupId,userId}:Message) {
    return [...this.jobs].filter(job=>job.groupId===groupId && job.userId===userId)
      .map(job=>job.name+' · '+stages[job.stage]+(job.web?' · 已读 '+job.web.pages+' 页':''));
  }

  interrupt(group:string) { this.latest.delete(group); }

  observe(message:Message) {
    const {groupId,userId,id}=message;
    const previous=this.latest.get(groupId);
    this.latest.set(groupId,id);
    if (!previous) return false;
    const candidates=[...this.jobs].filter(j=>j.groupId===groupId && j.userId===userId && j.lookup);
    if (candidates.length!==1) return false;
    const job=candidates[0]!, lookup=job.lookup!;
    if (job.stage==='sending' || lookup.cancelled || !lookup.allowed() ||
        previous!==(lookup.updates.ids.at(-1) ?? lookup.source)) return false;
    const action=lookup.updates.accept(message,Date.now()-job.started);
    if (action==='cancel') return this.cancelLookup(lookup);
    return action==='merged';
  }

  private cancelLookup(lookup:NonNullable<Job['lookup']>) {
    lookup.cancelled=true;
    return lookup.id===undefined || this.scheduler.cancel(lookup.id);
  }

  withdraw(group:string,id:string) {
    for (const job of this.jobs) if (job.groupId===group && job.lookup?.updates.ids.includes(id))
      this.cancelLookup(job.lookup);
  }

  // Speech is the reply itself. It uses the supervised background queue
  // without a separate acknowledgment or another generation by Main.
  async speak(task:Pick<Assignment,'message'|'allowed'|'send'|'sourceIds'>, voice:VoiceProvider,
      transcript:string, signal:AbortSignal, fallback?:(group:string,reason:string)=>void):Promise<Outcome> {
    signal.throwIfAborted();
    if (!task.allowed()) return 'skipped';
    const {groupId,userId,timestamp}=task.message;
    const tooLong = [...transcript].length > 120;
    if (tooLong || this.jobs.size>=8 || [...this.jobs].filter(j=>j.name==='语音回复').length>=maxSpeechJobs) {
      fallback?.(groupId, tooLong ? '语音过长' : '后台繁忙');
      await task.send(text(transcript),signal);
      return 'replied';
    }
    const deadline=passiveUntil(groupId,timestamp);
    const job:Job={groupId,userId,name:'语音回复',stage:'queued',started:Date.now(),updated:Date.now()};
    this.jobs.add(job);
    this.changed();
    const work=this.scheduler.schedule('direct',groupId,task.sourceIds,async abort=>{
      const valid=()=>task.allowed() && !abort.aborted && (deadline===undefined || Date.now()<deadline);
      if (!valid()) return 'skipped';
      job.stage='voice'; job.updated=Date.now(); this.changed();
      let segments:Segment[];
      try {
        const data=await voice.synthesize(transcript,abort);
        segments=[{type:'voice',data,transcript}];
      } catch {
        if (!valid()) return 'skipped';
        fallback?.(groupId,'本机合成失败');
        segments=text(transcript);
      }
      if (!valid()) return 'skipped';
      job.stage='sending'; job.updated=Date.now(); this.changed();
      await task.send(segments,abort);
      return 'replied';
    }, {resource:speech});
    void work.done.then(()=>{this.jobs.delete(job);this.changed();});
    return 'deferred';
  }

  async submit(task:Assignment,signal:AbortSignal):Promise<Outcome> {
    const {groupId,userId}=task.message;
    signal.throwIfAborted();
    if(!task.allowed())return 'skipped';
    if (this.jobs.size>=8 || [...this.jobs].filter(job=>job.groupId===groupId).length>=3) {
      await task.send(text('手上的任务还没做完，这次没接下，稍后再试吧。'),signal);
      return 'replied';
    }
    const job:Job={groupId,userId,name:task.name,stage:'acknowledging',started:Date.now(),updated:Date.now()};
    // Register the source before the receipt leaves. A cancellation while
    // sending prevents admission without replaying or aborting the receipt.
    if (task.updates) job.lookup={updates:task.updates,source:task.message.id,cancelled:false,allowed:task.allowed};
    this.jobs.add(job);
    this.changed();
    const progress:Progress=(stage,web)=>{
      if (stage==='writing' || stage==='sending') task.updates?.freeze();
      job.stage=stage;
      if(web)job.web=web;
      job.updated=Date.now();
      this.changed();
    };
    const remove=()=>{this.jobs.delete(job);this.changed();};
    let scheduled=false;
    try {
      await task.send(text(task.acknowledgement),signal,1);
      signal.throwIfAborted();
      if(job.lookup?.cancelled || !task.allowed())return 'replied';
      progress('queued');
      const work=this.scheduler.schedule('direct',groupId,task.sourceIds,async abort=>{
        if(job.lookup?.cancelled || !task.allowed())return 'skipped';
        // Only preparation failures are safe to acknowledge. An adapter
        // failure below may mean the message already reached the chat.
        const preparationFailed=async(error:unknown,check?:()=>void):Promise<never>=>{
          const denied=error instanceof BridgeError && ['QQ_DENIED','TOOL_POLICY_CHANGED','OUTBOUND_BLOCKED'].includes(error.code);
          if(!denied && !abort.aborted && task.allowed()){
            check?.();
            progress('sending');
            const message=isModelUnavailable(error) ? '模型暂时不可用，这次没能完成，稍后再试吧'
              : '刚才的'+task.name+'没能完成，稍后再试吧。';
            await task.send(text(message),abort,2,undefined,check);
          }
          throw error;
        };
        let result:Segment[] | PreparedReply;
        try {
          result=await task.run(abort,progress);
        } catch(error) {
          return preparationFailed(error);
        }
        abort.throwIfAborted();
        if(!task.allowed())return 'skipped';
        // Never attempt a second delivery if the first send was ambiguous.
        progress('sending');
        const reply:PreparedReply=Array.isArray(result) ? {segments:result} : result;
        try {
          await task.send(reply.segments,abort,2,undefined,reply.beforeDelivery);
        } catch (error) {
          const fallback=reply.fallback;
          const rejectedSticker=error instanceof ImageUploadRejected && reply.segments.some(s=>s.type==='image' && s.sticker);
          if (!fallback || (error!==fallback.reason && !rejectedSticker)) throw error;
          // No message was posted. Recheck permissions
          // before preparing text and again after its own outbound review.
          fallback.check();
          let replacement:Segment[];
          try {
            replacement=await fallback.prepare(abort,progress);
          } catch (failure) {
            return preparationFailed(failure,fallback.check);
          }
          progress('sending');
          await task.send(replacement,abort,2,undefined,fallback.check);
          return 'replied';
        }
        reply.delivered?.();
        return 'replied';
      });
      scheduled=true;
      if (job.lookup) job.lookup.id=work.id;
      void work.done.then(()=>{remove();task.settled?.();});
      return 'replied';
    } finally {
      if(!scheduled)remove();
    }
  }
}
