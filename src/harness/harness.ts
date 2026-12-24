import { randomUUID } from 'node:crypto';
import { BridgeError, maxVisionRequests, publicPage, webQuery } from '../bridge/protocol.js';
import { answerSchema, decisionSchema, structured, type ContextInput } from './agents.js';
import {
  messageSchema, type Config, type MemoryWriter, type Message, type OutputAdapter,
  type ProfileStore, type SearchBackend, type Segment, type TaskRunner,
} from './contracts.js';
import { imageSources, planImages, isImage, type Detail, type ImagePlan } from './image-query.js';
import { GateHistory, type Timeline } from './gate-history.js';
import { GroupRepeater, type Original, type Pending } from './repeat.js';
import type { ResearchTask, WebEvidence, WebProgress } from './web.js';
import { Delegations, type Progress } from './delegations.js';
import type { MentionAgent } from './mention.js';
import type { ModelRouter } from './models.js';
import {spokenTime,type ScheduleFeedback,type ScheduleTool} from './timing.js';
import type {ScheduledTasks,TimedJob} from './scheduled-tasks.js';
import { Scheduler, type Outcome, type Task } from './scheduler.js';
import { InMemoryMessages, type MessageStore } from './services.js';
import { executeCommand, parseCommand, redactPrivateCommands, type Command, type PersonalityPermit, type DrawAccess, type DrawingRequest } from './commands.js';

import { validPersonality } from './personality.js';
import { DrawingQueues, type DrawingProviders } from './drawings.js';

interface Ports {
  models: ModelRouter;
  schedules?:ScheduledTasks;
  mentions?:MentionAgent;
  onlineSince?:()=>number;
  output: OutputAdapter;
  repeatImage?: Original;
  messages?: MessageStore;
  mainHistories?: Map<string, GateHistory>;
  gateHistories?: Map<string, GateHistory>;
  openHistory?: (groupId: string, role: Timeline) => GateHistory;
  search?: SearchBackend;
  web?: (group:string, query:string, signal:AbortSignal)=>Promise<WebEvidence>;
  research?: (group:string, task:ResearchTask, signal:AbortSignal, progress:(value:WebProgress)=>void)=>Promise<WebEvidence>;
  researchInChat?: boolean;
  profiles?: ProfileStore;
  memory?: MemoryWriter;
  capabilities?: TaskRunner;
  draw?: DrawingProviders;
  drawings?: DrawingQueues;
  inspect?: (current:Message, plan:ImagePlan, signal:AbortSignal)=>Promise<Detail|undefined>;
  profileEnabled?: (groupId:string)=>boolean;
  profileHint?: (message:Message)=>void;
  onTask?: (task: Task) => void;
  onSkip?: (groupId: string, reason: 'QUEUE_FULL' | 'STALE_BATCH' | 'BATCH_LIMIT', count: number) => void;
  gateOnly?: (groupId: string) => string | undefined;
  personality?:(message:Message)=>PersonalityPermit|undefined;
  canReply?: (groupId:string)=>boolean;
  onProgress?:()=>void;
  canDraw?: (groupId:string)=>boolean;
  onDecision?: (event: { reply: boolean; reason?: string; count: number; gateGroup?: string }) => void;
}

function pagesIn(text:string){
  return (text.match(/https?:\/\/[^\s<>"'，。！？、；）】》]+/giu)??[])
    .map(raw=>raw.replace(/[.,;!?)\]]+$/u,''));
}

function includesPage(text:string,url:string) {
  const target=publicPage.safeParse(url).data;
  return !!target && pagesIn(text).some(raw=>publicPage.safeParse(raw).data===target);
}

type Prepare = (message: Message, signal: AbortSignal) => Promise<void>;

interface Window {
  triggers: Pending[];
  idleTimer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
}

interface WaitingBatch {
  id: string;
  items: Pending[];
  repeated: boolean;
  preparing: boolean;
  checkedThrough: number;
}
const maxWaiting = 32;
const drawAdmission = Symbol('draw-admission');

let arrival=0;
export class Harness {
  private readonly startedAt=Date.now();
  readonly mainHistories:Map<string,GateHistory>;
  private readonly order=new WeakMap<Message,number>();
  readonly messages: MessageStore;
  readonly gateHistories: Map<string, GateHistory>;
  readonly scheduler: Scheduler;
  readonly delegations: Delegations;
  get mentions(){return this.ports.mentions;}
  get background() { return this.delegations.scheduler; }
  private readonly vision:Scheduler;
  private readonly preparing=new WeakMap<Message,Promise<void>>();
  readonly drawings:DrawingQueues;
  private readonly config: Config;
  private readonly ports: Ports;
  private readonly preparations = new WeakMap<Message,Prepare>();
  private readonly drawingAccess = new WeakMap<Message,DrawAccess>();
  private readonly windows = new Map<string, Window>();
  private readonly waiting = new Map<string, WaitingBatch>();
  private readonly queuedAt = new WeakMap<Message, number>();
  private readonly commandIds = new Set<string>();
  readonly repeater: GroupRepeater;
  private readonly repeated = new WeakSet<Message>();

  constructor(config: Config, ports: Ports) {
    this.config = config;
    this.repeater = new GroupRepeater(ports.repeatImage, config.participation?.quiet);
    this.drawings = ports.drawings ?? new DrawingQueues(config.drawing,ports.draw);
    this.ports = ports;
    this.mainHistories = ports.mainHistories ?? new Map();
    this.gateHistories = ports.gateHistories ?? new Map();
    this.messages = ports.messages ?? new InMemoryMessages();
    this.delegations=new Delegations(ports.onTask,ports.onProgress);
    this.vision=new Scheduler(task=>ports.onTask?.({...task,id:'vision-'+task.id}),maxVisionRequests);
    this.scheduler = new Scheduler(task => {
      if (task.kind === 'batch' && task.state !== 'queued' && this.waiting.get(task.groupId)?.id === task.id) {
        this.waiting.delete(task.groupId);
      }
      ports.onTask?.(task);
    }, config.scheduling.parallelGroups);
  }

  receive(input: unknown, prepare?: Prepare, drawAccess?:DrawAccess) {
    const message = messageSchema.parse(input);
    const { userId, groupId } = message;
    message.isSelf ||= userId === this.config.botId;
    const key=JSON.stringify([groupId,message.id]);
    if (this.commandIds.has(key)) return {status:'duplicate'};
    const command=parseCommand(message);
    if (command) {
      if (message.isSelf) return {status:'self'};
      if (this.messages.get(groupId,message.id)) return {status:'duplicate'};
      this.repeater.interrupt(groupId);
      this.commandIds.add(key);
      if (this.commandIds.size>2048) this.commandIds.delete(this.commandIds.values().next().value!);
      if (this.ports.gateOnly?.(groupId)!==undefined) return {status:'observed'};
      if (this.scheduler.pendingCount >= maxWaiting) return this.overloaded(groupId);
      return {status:'queued',taskId:this.enqueueCommand(message,command,drawAccess)};
    }
    redactPrivateCommands(message);
    if (!this.messages.append(message)) return { status: 'duplicate' };
    // Private chats retain their short per-request context. Group gates append once,
    // independent of queue priority and of the raw store's capacity.
    if (!/^(qq:[^:]+:friend|ob11:[^:]+:private):/.test(groupId)) {
      let history = this.gateHistories.get(groupId);
      if (!history) this.gateHistories.set(groupId, history = this.ports.openHistory?.(groupId,'interest') ?? new GateHistory());
      this.mentions?.observe(message,history);
      history.append(message);
    }
    // Admission limits apply to work, not to deduplication or the input history.
    const direct = message.mentionedBot || message.explicit;
    if (!message.isSelf && this.scheduler.pendingCount >= maxWaiting && (direct || !this.waiting.has(groupId))) {
      return this.overloaded(groupId);
    }
    const observing = this.ports.gateOnly?.(groupId) !== undefined;
    if (observing) this.repeater.interrupt(groupId);
    const previous = observing ? undefined : this.repeater.observe(message);
    if (message.isSelf) return { status: 'self' };
    this.order.set(message,++arrival);
    if(drawAccess)this.drawingAccess.set(message,drawAccess);
    if (prepare) this.preparations.set(message,prepare);
    if (direct) {
      return { status: 'queued', taskId: this.enqueue('direct', [{ message }]) };
    }
    let window = this.windows.get(groupId);
    // Only ordinary messages restart the quiet period. The first arrival fixes the deadline.
    const idleTimer = setTimeout(() => this.flushGroup(groupId), this.config.windowMs);
    if (window) {
      clearTimeout(window.idleTimer);
      window.idleTimer = idleTimer;
    } else {
      const deadline = setTimeout(() => this.flushGroup(groupId), this.config.maxWaitMs);
      window = { triggers: [], idleTimer, deadline };
      this.windows.set(groupId, window);
    }
    window.triggers.push({ message, previous });
    if ((previous && previous.userId !== userId) || window.triggers.length >= this.config.maxBatch) {
      return { status: 'queued', taskId: this.flushGroup(groupId) };
    }
    return { status: 'buffered' };
  }

  get busy() { return !!this.windows.size || this.scheduler.busy || this.background.busy || this.vision.busy || !!this.mentions?.scheduler.busy; }

  private overloaded(groupId: string, count = 1) {
    this.repeater.interrupt(groupId);
    this.ports.onSkip?.(groupId,'QUEUE_FULL',count);
    return {status:'overloaded'};
  }

  // Commands never enter the message store, model histories or batch window.
  private enqueueCommand(message:Message,command:Command,drawAccess?:DrawAccess) {
    const {groupId,id}=message;
    const permit=command.name==='update' ? this.ports.personality?.(message) : undefined;
    // Token claims and drawing reservations share state across conversations.
    // Serialize admission only, leaving rendering and ordinary chat independent.
    return this.scheduler.schedule('command',groupId,[id],async signal=>{
      if (this.ports.gateOnly?.(groupId)!==undefined) return 'observed';
      if(command.name==='update')return this.updatePersonality(message,command.argument,permit,signal);
      const result=await executeCommand(command,message,{
        models:this.ports.models,schedules:this.ports.schedules,
        onlineSince:this.ports.onlineSince?.() ?? this.startedAt,
        drawingConfigured:this.drawings.configured,endpoints:this.drawings.endpoints,drawAccess,
      },signal);
      signal.throwIfAborted();
      if (!Array.isArray(result)) return this.submitDrawing(result,drawAccess,signal);
      const segments=result;
      if (!segments.length) return 'skipped';
      if(command.name==='status' && !command.argument){
        const pending=this.delegations.current(message);
        const first=segments[0];
        if(first?.type==='text' && pending.length)first.text+='\n'+pending.join('\n');
      }
      if (this.ports.gateOnly?.(groupId)!==undefined) return 'observed';
      await this.ports.output.send({groupId,replyToId:id,sourceIds:[id],segments},signal);
      return 'replied';
    },{resource:command.name==='draw' && this.drawings.configured ? drawAdmission : undefined}).id;
  }

  private async updatePersonality(message:Message,argument:string,permit:PersonalityPermit|undefined,
      signal:AbortSignal):Promise<Outcome>{
    const {groupId,id}=message;
    const allowed=()=>!!permit?.valid() && this.ports.gateOnly?.(groupId)===undefined &&
      (this.ports.canReply?.(groupId)??true);
    if(!permit || !allowed())return 'skipped';
    const sourceIds=[id];
    const send=async(segments:Segment[],abort:AbortSignal,sequence?:1|2)=>{
      abort.throwIfAborted();
      if(!allowed())throw new BridgeError('QQ_DENIED','Permission revoked.');
      await this.ports.output.send({groupId,replyToId:id,sourceIds,segments,sequence},abort);
    };
    const request=/^personality\s+([\s\S]+)$/i.exec(argument)?.[1]?.trim();
    if(!request || !validPersonality(request) || message.clipped || message.unresolvedQuote ||
        message.replyToId || message.quoteSourceId || message.embedded?.length || message.attachments.length){
      await send([{type:'text',text:'请单独发送 /update personality 新人设或修改要求，限 8192 字，不要引用或附带文件。'}],signal);
      return 'replied';
    }
    let restart:(()=>void)|undefined;
    return this.delegations.submit({
      message,sourceIds,name:'人设更新',allowed,send,
      acknowledgement:'我先核对一下人设，保存成功后会自动重启。',
      run:async(abort,progress)=>{
        progress('personality');
        const result=await permit.apply(request,abort);
        restart=result.restart;
        return [{type:'text',text:result.text}];
      },
      // A committed update must load even if the final receipt is lost.
      settled:()=>{if(restart)setImmediate(restart);},
    },signal);
  }

  private async submitDrawing(request:DrawingRequest, access:DrawAccess|undefined,
      signal:AbortSignal,delegation?:{ack:string;history:GateHistory;mode:'generate'|'edit'}):Promise<Outcome> {
    const {groupId,messageId:id,model}=request;
    const loadReference=this.drawings.acceptsReference(request)?access?.loadReference:undefined;
    const prepared=await this.drawings.prepare(request,signal,!!loadReference);
    signal.throwIfAborted();
    const allowed=()=>this.ports.gateOnly?.(groupId)===undefined && (!model || !!access?.registered())
      && (this.ports.canDraw?.(groupId)??true);
    const send=async (segments:Segment[],sequence:1|2,abort:AbortSignal,quote=false)=>{
      abort.throwIfAborted();
      if(!allowed())return;
      const receipt=await this.ports.output.send({groupId,replyToId:id,sourceIds:[id],segments,sequence,
        reference:quote?access?.reference:undefined},abort);
      if(delegation && !abort.aborted && this.mainHistories.get(groupId)===delegation.history){
        const text=segments.map(s=>s.type==='text'?s.text:'〔图片〕').join(' ');
        delegation.history.append(messageSchema.parse({groupId,id:receipt?.id??'sent-'+randomUUID(),
          userId:this.config.botId,isSelf:true,replyToId:id,text}));
      }
    };
    const text=(content:string):Segment=>({type:'text',text:content});
    if(!model && (request.prompt.length>12000 || access?.referenceKind==='multiple' ||
        (delegation?.mode==='edit' && !loadReference) || access?.referenceKind==='missing')){
      const message=request.prompt.length>12000?'提示词过长，请缩短后重试。':
        access?.referenceKind==='multiple'?'请只附上或引用一张要编辑的原图。':'未能读取引用的原图，请重新附上或引用单张图片。';
      await send([text(message)],1,signal,true);
      return 'replied';
    }
    if('error' in prepared){
      await send([text(prepared.error)],1,signal);
      return 'replied';
    }
    const {prompt}=prepared;
    const say=async(stage:'accepted'|'finished'|'full',waiting:number,abort:AbortSignal,image?:Buffer)=>{
      try {return await this.ports.models.drawingText(stage,prompt,waiting,abort,image,groupId);}
      catch {
        abort.throwIfAborted();
        return {accepted:'这张图我接下了。',finished:'画好了。',full:'绘图队列已经满了，请稍后再试。'}[stage];
      }
    };
    const ticket=this.drawings.offer(prepared,allowed,async(image,abort)=>{
      abort.throwIfAborted();
      if(!allowed())return;
      if(!image) {
        const failure=loadReference && !prepared.referenceImage
          ? '未能读取引用的原图，请重新引用本会话中的图片。' : '绘图任务未完成，请稍后再试。';
        await send([text(failure)],2,abort);
        return;
      }
      const segments:Segment[]=[];
      if(!model)segments.push(text(await say('finished',0,abort,image)));
      segments.push({type:'image',data:image});
      await send(segments,2,abort);
    },delegation ? loadReference : undefined);
    if(ticket.status==='cooldown')return 'skipped';
    if(ticket.status==='unavailable'){
      await send([text(model?'指定的绘图模型暂不可用。':'默认绘图服务尚未配置，暂时无法画图。')],1,signal);
    } else if(ticket.status==='full') {
      const reason=await say('full',this.config.drawing.maxWaiting,signal);
      await send([text(reason)],1,signal,true);
    } else if(ticket.status==='accepted') {
      try {
        // Explicit /draw commands validate references before saying they started.
        // A Main delegation acknowledges the request before loading the file.
        if(!delegation && loadReference){
          if(!allowed()){ticket.cancel();return 'skipped';}
          const original=await loadReference(signal).catch(()=>undefined);
          signal.throwIfAborted();
          if(!original){
            ticket.cancel();
            await send([text('未能读取引用的原图，请重新引用本会话中的图片。')],1,signal);
            return 'replied';
          }
          prepared.referenceImage=original;
        }
        const ack=model?'已开始绘图':delegation?.ack??await say('accepted',ticket.waiting,signal);
        await send([text(ack)],1,signal,!model);
        signal.throwIfAborted();
        if(!allowed()){ticket.cancel();return 'skipped';}
        ticket.start();
      } catch(err) {
        ticket.cancel();
        throw err;
      }
    }
    return 'replied';
  }

  // A management request gets exactly one scoped lookup and at most one
  // mutation. No tool arguments or internal keys are appended to chat history.
  private async handleSchedule(sender:Message,action:ScheduleTool,context:ContextInput,
      history:GateHistory,signal:AbortSignal,allowed:()=>boolean):Promise<string>{
    const tasks=this.ports.schedules!;
    const check=()=>{
      signal.throwIfAborted();
      if(!allowed())throw new BridgeError('QQ_DENIED','Schedule access revoked.');
    };
    const follow=async(feedback:ScheduleFeedback,manage=false)=>{
      check();
      const result=await this.ports.models.ask('main',{
        kind:context.kind,triggers:context.triggers,mainHistory:history,
        scheduleEnabled:manage,scheduleFeedback:feedback,
      },signal);
      check();
      return result.answer??structured(result.text,answerSchema,true);
    };
    const clean=(s:string)=>!!s.trim() && !/(?:\/tasks\b|#?[a-f0-9]{10}\b|任务编号|schedule_)/i.test(s);
    const call=(tool:ScheduleTool):ScheduleFeedback=>{
      check();
      if('text' in tool && tool.text && pagesIn(tool.text).some(url=>!includesPage(sender.text,url))){
        return {action:tool.action,message:'请在这条消息里直接贴出想要定时查看的公开链接。'};
      }
      const {id:_,...result}=tasks.invoke(sender,tool);
      return result;
    };
    if('id' in action){
      // Older providers may try a guessed ID. Always look up actual candidates.
      action={action:'list',source:action.source,purpose:action.action};
    }
    let feedback=call(action);
    if(feedback.action==='list'){
      if(!feedback.entries?.length)return feedback.message;
      const manage=!!feedback.purpose && feedback.purpose!=='list';
      const clarification='你指的是哪一项？可以告诉我时间或要做的事。';
      try{
        const answer=await follow(feedback,manage);
        const tool=answer.schedule;
        if(!tool)return clean(answer.text)?answer.text:manage?clarification:feedback.message;
        if(!manage || !('id' in tool) || tool.action!==feedback.purpose ||
           tool.source!==action.source || !feedback.entries.some(row=>row.id===tool.id))return clarification;
        feedback=call(tool);
      }catch{
        check();
        return manage?clarification:feedback.message;
      }
    }
    // The operation already committed. Failure to phrase the acknowledgement
    // must never re-run it. For very short timers reply before they ring.
    if(!feedback.committed || (feedback.due && feedback.due-Date.now()<20000))return feedback.message;
    try{
      const answer=await follow(feedback);
      if(answer.schedule || !clean(answer.text))return feedback.message;
      if(!feedback.due)return answer.text;
      const time=spokenTime(feedback.due,Date.now());
      const phrase=feedback.repeat==='一次'?time:feedback.repeat+'，下次是'+time;
      if(answer.text.split('{{time}}').length!==2 || /今天|明天|明早|后天|今晚|\d{1,2}[:：]\d{2}/.test(answer.text))
        return feedback.message;
      return answer.text.replace('{{time}}',phrase);
    }catch{
      check();
      return feedback.message;
    }
  }

  // Scheduled turns have no authority to impersonate a new QQ message.
  // Only an isolated Main call and one public research delegation are available.
  private async timedAnswer(job:TimedJob,signal:AbortSignal){
    const message=messageSchema.parse({id:job.id,groupId:job.groupId,userId:'requester',text:job.text});
    const mainHistory=new GateHistory('main');
    mainHistory.append(message);
    const context:ContextInput={kind:'direct',mainHistory,triggers:[message],scheduled:true,
      researchEnabled:!!this.ports.research};
    const ask=async()=>{
      signal.throwIfAborted();
      const result=await this.ports.models.ask('main',context,signal);
      return result.answer??structured(result.text,answerSchema,true);
    };
    let answer=await ask();
    if(answer.webFetch){
      const task=answer.webFetch;
      signal.throwIfAborted();
      context.web=this.ports.research && webQuery.safeParse(task.prompt).success &&
        (!task.url || includesPage(job.text,task.url))
        ? await this.ports.research(job.groupId,task,signal,()=>{}) : {status:'blocked',sources:[]};
      answer=await ask();
    }
    if(!answer.text || answer.webFetch || answer.draw || answer.request || answer.schedule)
      throw new BridgeError('INVALID_MAIN_SCHEMA','Invalid scheduled response.');
    return answer.text;
  }

  async runScheduled(job:TimedJob,signal:AbortSignal,save:(text:string)=>void){
    const {groupId}=job;
    const check=()=>{
      signal.throwIfAborted();
      if(this.ports.gateOnly?.(groupId)!==undefined || !(this.ports.canReply?.(groupId)??true))
        throw new BridgeError('QQ_DENIED','Scheduled delivery no longer permitted.');
    };
    check();
    let text=job.text;
    if(job.kind==='agent'){
      const work=this.background.schedule('direct',groupId,[],async abort=>{
        check();
        text=await this.timedAnswer(job,AbortSignal.any([signal,abort]));
        return 'observed';
      });
      const stop=()=>this.background.cancel(work.id);
      signal.addEventListener('abort',stop,{once:true});
      try{
        const result=await work.done;
        if(result.state!=='completed')throw new BridgeError(result.error??'CANCELLED','Scheduled inference failed.');
      }finally{signal.removeEventListener('abort',stop);}
    }
    check();
    const content=text;
    save(content);
    const segments:Segment[]=[{type:'text',text:content}];
    const target=job.replyTo && job.expires && Date.now()<job.expires
      ? {replyToId:job.replyTo,sequence:2 as const} : {proactive:true as const};
    const receipt=await this.ports.output.send({groupId,...target,sourceIds:[],segments},signal);
    this.mainHistories.get(groupId)?.append(messageSchema.parse({
      groupId,id:receipt?.id??'sent-'+randomUUID(),userId:this.config.botId,isSelf:true,text:content,
    }));
  }

  async flush() {
    for (const groupId of this.windows.keys()) this.flushGroup(groupId);
    // Silent vision can submit a captioned turn back to the foreground.
    do {
      await this.scheduler.idle();
      await Promise.all([this.vision.idle(),this.mentions?.scheduler.idle()]);
    } while(this.scheduler.busy || this.vision.busy || this.mentions?.scheduler.busy);
    await Promise.all([this.background.idle(),this.drawings.idle()]);
  }

  cancelGroups(matches: (groupId: string) => boolean) {
    this.repeater.clear(matches);
    for (const groupId of this.windows.keys()) if (matches(groupId)) this.takeWindow(groupId);
    this.drawings.cancelGroups(matches);
    this.scheduler.cancelAll(matches);
    this.vision.cancelAll(matches);
    this.mentions?.scheduler.cancelAll(matches);
    this.background.cancelAll(matches);
  }

  // A disconnected transport cannot deliver replies. Drop its windows before stopping Pi.
  async stop() {
    this.cancelGroups(() => true);
    await Promise.all([this.scheduler.idle(),this.vision.idle(),this.background.idle(),this.mentions?.scheduler.idle()]);
  }

  proposeMemory(groupId: string, sourceIds: string[]) {
    if (!sourceIds.length || sourceIds.length > this.config.maxBatch) throw new RangeError('Invalid memory batch.');
    const triggers = sourceIds.map(id => {
      const message = this.messages.get(groupId, id);
      if (!message) throw new BridgeError('UNKNOWN_SOURCE', 'Memory source not found in group.');
      return message;
    });
    return this.background.enqueue('memory', groupId, [...sourceIds], async signal => {
      if (!this.ports.memory) throw new BridgeError('NO_WRITER', 'Memory writer unavailable.');
      const result = await this.ports.models.ask('memory', { kind: 'memory', triggers }, signal);
      if (!result.text.trim() || result.text.trim() === 'NONE') return 'skipped';
      await this.ports.memory.propose(groupId, result);
      return 'proposed';
    });
  }

  private takeWindow(groupId: string) {
    const window = this.windows.get(groupId);
    if (!window) return;
    clearTimeout(window.idleTimer);
    clearTimeout(window.deadline);
    this.windows.delete(groupId);
    return window.triggers;
  }

  private flushGroup(groupId: string) {
    const triggers = this.takeWindow(groupId);
    if (!triggers) return;
    if (this.scheduler.pendingCount >= maxWaiting && !this.waiting.has(groupId)) {
      this.overloaded(groupId,triggers.length);
      return;
    }
    const now = Date.now();
    for (const item of triggers) this.queuedAt.set(item.message,now);
    return this.enqueue('batch', triggers);
  }

  private stale(message: Message) {
    const queued = this.queuedAt.get(message);
    return queued !== undefined && Date.now() - queued > this.config.scheduling.maxBatchAgeMs;
  }

  private async checkRepeats(work: WaitingBatch, signal: AbortSignal) {
    try {
      // A waiting batch can absorb more windows while downloading. Always
      // look at its bounded current suffix instead of chaining another job.
      while (true) {
        signal.throwIfAborted();
        const item = work.items.find(({message,previous})=>previous && this.order.get(message)! > work.checkedThrough);
        if (!item?.previous) break;
        work.checkedThrough = this.order.get(item.message)!;
        const groupId = item.message.groupId;
        if (this.stale(item.message) || this.ports.gateOnly?.(groupId) !== undefined) continue;
        const reply = await this.repeater.match(item, signal);
        if (!reply) continue;
        signal.throwIfAborted();
        this.repeated.add(item.previous);
        this.repeated.add(item.message);
        if (reply !== 'continued' && this.ports.gateOnly?.(groupId) === undefined) {
          await this.ports.output.send(reply, signal);
          work.repeated = true;
        }
      }
      // If one speaker repeated the text before another joined, the earlier
      // copies belong to the same run. Never infer image equality from a caption.
      for (let i = work.items.length - 1; i > 0; i--) {
        const { message, previous } = work.items[i]!;
        if (previous && !message.attachments.length && this.repeated.has(message)) this.repeated.add(previous);
      }
    } finally {
      work.preparing = false;
    }
  }

  private enqueue(kind: 'direct' | 'batch', batch: Pending[]) {
    const groupId = batch[0]!.message.groupId;
    const waiting = kind === 'batch' ? this.waiting.get(groupId) : undefined;
    const work = waiting ?? { id:'', items:batch, repeated:false, preparing:false, checkedThrough:0 };
    const prepare = !work.preparing && batch.some(item=>item.previous)
      ? (signal: AbortSignal) => this.checkRepeats(work,signal) : undefined;
    if (prepare) work.preparing = true;
    if (waiting) {
      // Keep the existing queue position. Overflow stays in history but cannot
      // become an unbounded list of trigger IDs in the next model request.
      const joined = waiting.items.concat(batch);
      work.items = joined.slice(-this.config.maxBatch);
      if (joined.length > work.items.length) this.ports.onSkip?.(groupId,'BATCH_LIMIT',joined.length-work.items.length);
      this.scheduler.updateBatch(work.id,work.items.map(item=>item.message.id),prepare);
      return work.id;
    }
    const route=async(signal:AbortSignal):Promise<Outcome>=>{
      // An adjacent match may finish while the first image is being analyzed.
      const triggers: Message[] = [];
      let expired = 0;
      for (const {message} of work.items) {
        if (this.stale(message)) expired++;
        else if (!this.repeated.has(message)) {
          triggers.push(message);
          continue;
        }
        this.drawingAccess.delete(message);
      }
      if (expired) this.ports.onSkip?.(groupId,'STALE_BATCH',expired);
      if (!triggers.length) return work.repeated ? 'replied' : 'skipped';
      const last = triggers.at(-1)!;
      const ids = triggers.map(m => m.id);
      // Read through the last trigger, not through the end of the queue at execution time.
      const limit = this.config.recentMessages;
      const recent = limit === 0 ? [] : this.messages.recent(last.groupId, last.id, limit + ids.length)
        .filter(m => !ids.includes(m.id)).slice(-limit);
      try {
        const outcome=await this.chat({ kind, triggers, recent }, last, signal);
        if(!signal.aborted)for(const m of triggers)this.describeLater(m);
        return outcome;
      } finally {
        for(const m of triggers)this.drawingAccess.delete(m);
      }
    };
    work.id = this.scheduler.enqueue(kind, groupId, batch.map(item => item.message.id), async signal => {
      const messages=work.items.map(item=>item.message).filter(m=>!this.repeated.has(m) && !this.stale(m));
      // When a question has text the gate can request the original directly.
      // A picture-only turn needs a caption first. Resume it after vision,
      // allowing later chat and commands through while the image is processed.
      const earlyGate=this.ports.inspect && this.ports.gateOnly?.(groupId)===undefined &&
        messages.some(m=>m.text.trim() && m.text.trim()!=='@');
      if(!earlyGate){
        const needed=new Set<Message>();
        for(const message of messages){
          const parent=this.imageParent(message);
          if(parent && this.preparations.has(parent))needed.add(parent);
          if(this.preparations.has(message)){
            if(message.attachments.some(isImage))needed.add(message);
            else await this.prepare(message,signal);
          }
        }
        if(needed.size){
          if(this.vision.pendingCount>=maxWaiting){
            this.overloaded(groupId,messages.length);
            return 'skipped';
          }
          const ids=messages.map(m=>m.id);
          this.vision.enqueue('memory',groupId,ids,async abort=>{
            for(const m of needed)await this.prepare(m,abort);
            abort.throwIfAborted();
            if(this.scheduler.pendingCount>=maxWaiting)this.overloaded(groupId,ids.length);
            else this.scheduler.enqueue(kind,groupId,ids,route);
            return 'observed';
          });
          return 'observed';
        }
      }
      return route(signal);
    }, prepare);
    if (kind === 'batch') this.waiting.set(groupId,work);
    return work.id;
  }

  private imageParent(message:Message) {
    let id = message.quoteSourceId ?? message.replyToId;
    // Only walk explicit links in this conversation. A bot reply can in turn
    // refer to a user who quoted a photo or a previous answer.
    for (let depth=0; id && depth<4; ++depth) {
      const source = this.messages.get(message.groupId,id);
      if (!source || source === message) return;
      if (source.attachments.some(isImage)) return source;
      id = source.quoteSourceId ?? source.replyToId;
    }
  }

  private describeLater(message:Message) {
    if(!this.preparations.has(message) || this.preparing.has(message) || this.vision.pendingCount>=maxWaiting)return;
    const {done}=this.vision.schedule('memory',message.groupId,[message.id],async signal=>{
      await this.prepare(message,signal);
      return 'observed';
    });
    this.preparing.set(message,done.then(()=>{this.preparing.delete(message);}));
  }

  private async prepareOnce(message:Message,signal:AbortSignal) {
    this.describeLater(message);
    const pending=this.preparing.get(message);
    if(pending)await pending;
    signal.throwIfAborted();
    if(!pending && this.preparations.has(message))await this.prepare(message,signal);
  }

  private async prepare(message:Message,signal:AbortSignal) {
    const fn=this.preparations.get(message);
    if (!fn) return;
    signal.throwIfAborted();
    await fn(message,signal);
    signal.throwIfAborted();
    this.preparations.delete(message);
    this.gateHistories.get(message.groupId)?.refresh(message);
    this.mainHistories.get(message.groupId)?.refresh(message);
    this.mentions?.histories.get(message.groupId)?.refresh(message);
  }

  private async chat(context: ContextInput, last: Message, signal: AbortSignal): Promise<Outcome> {
    const { models, profiles } = this.ports;
    // Capture the policy before the call. A positive decision in observation mode is terminal,
    // including direct mentions and requests for retrieval.
    const gateGroup = this.ports.gateOnly?.(last.groupId);
    const gateHistory = this.gateHistories.get(last.groupId);
    context.profileEnabled=this.ports.profileEnabled?.(last.groupId);
    context.scheduleEnabled=gateGroup===undefined && !!this.ports.schedules;
    context.detailEnabled=gateGroup===undefined && !!this.ports.inspect;
    context.researchEnabled=gateGroup===undefined && this.ports.researchInChat!==false && !!this.ports.research;
    context.webEnabled=gateGroup===undefined && !context.researchEnabled && !!this.ports.web;
    context.drawEnabled=gateGroup===undefined && (this.ports.canDraw?.(last.groupId)??true)
      && this.drawings.regularAvailable;
    const sources=context.detailEnabled
      ? imageSources(context.triggers,context.recent ?? [],m=>this.imageParent(m)) : [];
    const imageOptions=sources.length ? sources.map(s=>s.option) : undefined;
    const topicOwner=last.userId;
    const topics=gateGroup===undefined && context.profileEnabled ? profiles?.topics?.(last.groupId,topicOwner) : undefined;
    const recentTopics=topics?.length ? topics : undefined;
    const allowed=()=>this.ports.gateOnly?.(last.groupId)===undefined && (this.ports.canReply?.(last.groupId)??true);
    const pendingMention=last.mentionedBot && !last.explicit && gateGroup===undefined
      ? this.mentions?.start(last,allowed) : undefined;
    const gate = await models.ask('interest', { ...context, gateHistory, imageOptions, recentTopics }, signal, gateGroup)
      .catch(error=>{pendingMention?.cancel?.();throw error;});
    const decision = gate.decision ?? structured(gate.text, decisionSchema);
    this.ports.onDecision?.({
      reply: decision.reply, count: context.triggers.length, reason: decision.reason, gateGroup,
    });
    const suggest=(hints:number[]|undefined,ids:string[])=>{
      if (!context.profileEnabled || !hints) return;
      for (const i of new Set(hints)) {
        const original=context.triggers.find(m=>m.id===ids[i]);
        if(original)this.ports.profileHint?.(original);
      }
    };
    suggest(decision.profileHints,gate.sourceIds);
    if (gateGroup !== undefined) return 'observed';
    if (!decision.reply || context.triggers.every(m => this.repeated.has(m))){
      pendingMention?.cancel?.();
      return 'skipped';
    }

    if(decision.focus?.length && context.triggers.length>1) {
      const selected=new Set(decision.focus.map(i=>gate.sourceIds[i]));
      const focused=context.triggers.filter(m=>selected.has(m.id));
      if(focused.length){context.triggers=focused;last=focused.at(-1)!;}
    }
    const {groupId,userId}=last;
    // Topic references are local to the speaker who owned the gate options.
    const recentRefs=userId===topicOwner
      ? recentTopics?.filter(t=>decision.recentRefs?.includes(t.ref)).map(t=>t.ref) : undefined;
    // If analysis is slower than the gate, let the room handle its next
    // turn now. Re-enter the foreground only to answer this original @.
    const respond=async(signal:AbortSignal):Promise<Outcome>=>{
      context.mention=pendingMention?.value;
      return this.respond(context,last,signal,{decision,suggest,recentRefs,allowed,sources});
    };
    if(!pendingMention || pendingMention.value)return respond(signal);
    const access=this.drawingAccess.get(last);
    pendingMention.resume=()=>{
      if(signal.aborted || !allowed())return;
      if(this.scheduler.pendingCount>=maxWaiting){this.overloaded(groupId);return;}
      this.scheduler.enqueue('direct',groupId,[last.id],async next=>{
        if(access)this.drawingAccess.set(last,access);
        try {return await respond(next);}
        finally {this.drawingAccess.delete(last);}
      });
    };
    return 'deferred';
  }

  private async respond(context:ContextInput,last:Message,signal:AbortSignal,
      {decision,suggest,recentRefs,allowed,sources}:{
        decision:ReturnType<typeof decisionSchema.parse>;
        suggest:(hints:number[]|undefined,ids:string[])=>void;
        recentRefs?:string[];allowed:()=>boolean;sources:ReturnType<typeof imageSources>;
      }):Promise<Outcome>{
    const {groupId,userId}=last;
    const { models, search, profiles, capabilities, output } = this.ports;
    signal.throwIfAborted();
    if(!allowed())return 'skipped';
    const plan=context.detailEnabled ? planImages(sources,decision.imageQuery,context.triggers) : undefined;
    const lookup=decision.needRag && !!search && models.roleReady('rag');
    const memory=lookup || (!!profiles && (decision.needRag || !!recentRefs?.length));
    const legacy=context.webEnabled && decision.webQuery!=null && this.ports.web;
    const image=plan?.action==='inspect';
    const gather=async (abort:AbortSignal,progress?:Progress)=>{
      if (plan && this.ports.inspect && (plan.action!=='skip' ||
          sources.some(s=>s.trigger && context.triggers.includes(s.trigger)))) {
        if (plan.action==='inspect'){
          progress?.('image');
          await this.prepareOnce(plan.message,abort);
        }
        abort.throwIfAborted();
        context.detail=await this.ports.inspect!(last,plan,abort);
      }
      abort.throwIfAborted();
      if(legacy){
        progress?.('search');
        context.web=await legacy(groupId,decision.webQuery!,abort);
      }
      abort.throwIfAborted();
      if(memory)progress?.('memory');
      if(lookup){
        const retrieval=await models.ask('rag',context,abort);
        const query=retrieval.text.trim().slice(0,256);
        abort.throwIfAborted();
        if(query)context.evidence=await search!.search(groupId,query,abort);
      }
      abort.throwIfAborted();
      context.profile=await profiles?.get(groupId,userId,
        context.profileEnabled ? (decision.needRag ? 2 : 1) : (decision.needRag ? 1 : 0),last.text,recentRefs);
    };
    // Main has its own append-only history. Evidence stays transient.
    let history=this.mainHistories.get(groupId);
    if(!history)this.mainHistories.set(groupId,history=this.ports.openHistory?.(groupId,'main') ?? new GateHistory('main'));
    history.admit(context.triggers,this.order.get(last)!);
    context.scheduleEnabled=context.scheduleEnabled && context.triggers.every(m=>
      !m.isSelf && m.userId===userId && !m.clipped && m.text.trim() &&
      !['@','〔引用消息〕','〔聊天记录〕','〔合并转发〕'].includes(m.text.trim()));
    const pending=this.delegations.current(last);
    if(pending.length)context.pendingTasks=pending;
    if(context.drawEnabled){
      context.drawOptions=context.triggers.flatMap((m,source)=>{
        if(m.clipped || m.isSelf || !m.text.trim() || ['@','〔引用消息〕','〔聊天记录〕'].includes(m.text.trim()))return [];
        const access=this.drawingAccess.get(m);
        const reference=access?.referenceKind ?? (access?.loadReference?'quote':
          m.unresolvedQuote || m.attachments.some(isImage)?'missing':'none');
        return [{source,reference}];
      });
    }
    const sourceIds=context.triggers.map(m=>m.id);
    const reference=this.drawingAccess.get(last)?.reference;
    const send=async (segments:Segment[],abort:AbortSignal,sequence?:1|2)=>{
      abort.throwIfAborted();
      if(!allowed())throw new BridgeError('QQ_DENIED','Reply no longer permitted.');
      const receipt=await output.send({groupId,replyToId:last.id,sourceIds,segments,
        ...(sequence && {sequence,reference:sequence===1?reference:undefined})},abort);
      if(this.mainHistories.get(groupId)!==history)return;
      const text=segments.map(s=>s.type==='text'?s.text:'〔附件〕').join(' ');
      history.append(messageSchema.parse({groupId,id:receipt?.id??'sent-'+randomUUID(),
        userId:this.config.botId,isSelf:true,replyToId:last.id,text}));
    };
    const assignment={message:last,sourceIds,send,allowed};
    const askMain=async (timeline:GateHistory,abort:AbortSignal,followUp=false)=>{
      abort.throwIfAborted();
      if(!allowed())throw new BridgeError('QQ_DENIED','Reply no longer permitted.');
      const result=await models.ask('main',{...context,recent:[],mainHistory:timeline,followUp,
        ...(followUp && {scheduleEnabled:false,drawEnabled:false,drawOptions:undefined,pendingTasks:undefined})},abort);
      const answer=result.answer ?? structured(result.text,answerSchema,true);
      abort.throwIfAborted();
      if(allowed())suggest(answer.profileHints,result.sourceIds);
      return answer;
    };
    const eligible=(task:ResearchTask)=>{
      if(!this.ports.research || !context.researchEnabled || context.web || !webQuery.safeParse(task.prompt).success)return false;
      if(task.url===undefined)return true;
      return context.triggers.some(m=>!m.clipped && includesPage(m.text,task.url!));
    };
    const delegate=(name:string,acknowledgement:string,web?:ResearchTask)=>{
      const view=history.fork(context.triggers);
      return this.delegations.submit({...assignment,name,acknowledgement,run:async(abort,progress)=>{
        if(!web){
          await gather(abort,progress);
          for(const m of context.triggers)view.refresh(m);
        }
        const research=async(task:ResearchTask)=>{
          abort.throwIfAborted();
          if(!allowed() || !eligible(task))return {status:'blocked' as const,sources:[]};
          progress(task.url?'fetch':'search');
          return this.ports.research!(groupId,task,abort,value=>progress(value.stage,value));
        };
        if(web)context.web=await research(web);
        progress('writing');
        let final=await askMain(view,abort,true);
        // Main can refine an image or memory question with one public lookup.
        // Neither page data nor a previous lookup can start another action.
        if(!web && !context.web && final.webFetch){
          context.web=await research(final.webFetch);
          progress('writing');
          final=await askMain(view,abort,true);
        }
        if(final.webFetch || final.draw || final.request || final.schedule || !final.text)
          throw new BridgeError('INVALID_MAIN_SCHEMA','Expected a final reply.');
        return [{type:'text',text:final.text}];
      }},signal);
    };
    if(image || memory || legacy){
      const names=[image && '原图',memory && '聊天记录',legacy && '网页'].filter(Boolean).join('和');
      return delegate(names+'查询','我去翻一下'+names+'，看完回你。');
    }
    await gather(signal);
    const answer=await askMain(history,signal);
    if (!allowed() || context.triggers.every(m=>this.repeated.has(m)))return 'skipped';
    if(answer.schedule){
      const tool=answer.schedule;
      const sender=context.triggers[tool.source];
      if(!context.scheduleEnabled || !this.ports.schedules || !sender || sender.userId!==userId ||
          sender.id!==sourceIds[tool.source])throw new BridgeError('CAPABILITY_DENIED','Invalid schedule source.');
      const text=await this.handleSchedule(sender,tool,context,history,signal,allowed);
      signal.throwIfAborted();
      if(!allowed())return 'skipped';
      // The host reports the persisted result, never a model's predicted success.
      if(sender===last)await send([{type:'text',text}],signal);
      else await output.send({groupId,replyToId:sender.id,sourceIds:[sender.id],segments:[{type:'text',text}]},signal);
      return 'replied';
    }
    if(answer.webFetch){
      if(!eligible(answer.webFetch)){
        await send([{type:'text',text:'这次没法安全地查到公开资料，可以换个公开链接或简短的问题吗？'}],signal);
        return 'replied';
      }
      return delegate('联网查询',answer.text || (answer.webFetch.url ?
        '我去读一下你发的网页，核对完回你。' : '我去查一下公开资料，核对完回你。'),answer.webFetch);
    }
    if(answer.draw){
      const {source,mode,prompt}=answer.draw;
      const trigger=context.triggers[source];
      if(!context.drawEnabled || !trigger || trigger.id!==sourceIds[source] ||
          !context.drawOptions?.some(o=>o.source===source))throw new BridgeError('CAPABILITY_DENIED','Invalid drawing source.');
      return this.submitDrawing({groupId,messageId:trigger.id,userId:trigger.userId,prompt},
        this.drawingAccess.get(trigger),signal,{ack:answer.text,history,mode});
    }
    const request=answer.request;
    if(request){
      if(!capabilities || capabilities.supports?.(request.capability)===false)
        throw new BridgeError('CAPABILITY_DENIED','No capability runner.');
      return this.delegations.submit({...assignment,name:'附件处理',acknowledgement:answer.text,
        run:async(abort,progress)=>{
          progress('asset');
          const asset=await capabilities.run(groupId,request,abort);
          return [{type:'text',text:'处理好了。'},{type:'asset',asset}];
        }},signal);
    }
    await send([{type:'text',text:answer.text}],signal);
    return 'replied';
  }
}
