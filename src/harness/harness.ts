import { randomUUID } from 'node:crypto';
import { BridgeError } from '../bridge/protocol.js';
import { answerSchema, decisionSchema, structured, type ContextInput } from './agents.js';
import {
  messageSchema, type Config, type MemoryWriter, type Message, type OutputAdapter,
  type ProfileStore, type SearchBackend, type Segment, type TaskRunner,
} from './contracts.js';
import { imageSources, planImages, isImage, type Detail, type ImagePlan } from './image-query.js';
import { GateHistory } from './gate-history.js';
import { GroupRepeater, type Original, type Pending } from './repeat.js';
import type { WebEvidence } from './web.js';
import type { ModelRouter } from './models.js';
import { Scheduler, type Outcome, type Task } from './scheduler.js';
import { InMemoryMessages, type MessageStore } from './services.js';
import { executeCommand, parseCommand, redactDrawAuth, type Command, type DrawAccess, type DrawingRequest } from './commands.js';

import { DrawingQueues, type DrawingProviders } from './drawings.js';

interface Ports {
  models: ModelRouter;
  onlineSince?:()=>number;
  output: OutputAdapter;
  repeatImage?: Original;
  messages?: MessageStore;
  mainHistories?: Map<string, GateHistory>;
  gateHistories?: Map<string, GateHistory>;
  search?: SearchBackend;
  web?: (group:string, query:string, signal:AbortSignal)=>Promise<WebEvidence>;
  profiles?: ProfileStore;
  memory?: MemoryWriter;
  capabilities?: TaskRunner;
  draw?: DrawingProviders;
  drawings?: DrawingQueues;
  inspect?: (current:Message, plan:ImagePlan, signal:AbortSignal)=>Promise<Detail|undefined>;
  profileEnabled?: (groupId:string)=>boolean;
  profileHint?: (message:Message)=>void;
  onTask?: (task: Task) => void;
  gateOnly?: (groupId: string) => string | undefined;
  canDraw?: (groupId:string)=>boolean;
  onDecision?: (event: { reply: boolean; reason?: string; count: number; gateGroup?: string }) => void;
}

type Prepare = (message: Message, signal: AbortSignal) => Promise<void>;

interface Window {
  triggers: Pending[];
  idleTimer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
}

let arrival=0;
export class Harness {
  private readonly startedAt=Date.now();
  readonly mainHistories:Map<string,GateHistory>;
  private readonly order=new WeakMap<Message,number>();
  readonly messages: MessageStore;
  readonly gateHistories: Map<string, GateHistory>;
  readonly scheduler: Scheduler;
  readonly drawings:DrawingQueues;
  private readonly config: Config;
  private readonly ports: Ports;
  private readonly preparations = new WeakMap<Message,Prepare>();
  private readonly drawingAccess = new WeakMap<Message,DrawAccess>();
  private readonly windows = new Map<string, Window>();
  private readonly commandIds = new Set<string>();
  readonly repeater: GroupRepeater;

  constructor(config: Config, ports: Ports) {
    this.config = config;
    this.repeater = new GroupRepeater(ports.repeatImage, config.participation?.quiet);
    this.drawings = ports.drawings ?? new DrawingQueues(config.drawing,ports.draw);
    this.ports = ports;
    this.mainHistories = ports.mainHistories ?? new Map();
    this.gateHistories = ports.gateHistories ?? new Map();
    this.messages = ports.messages ?? new InMemoryMessages();
    this.scheduler = new Scheduler(ports.onTask);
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
      return {status:'queued',taskId:this.enqueueCommand(message,command,drawAccess)};
    }
    redactDrawAuth(message);
    if (!this.messages.append(message)) return { status: 'duplicate' };
    // Private chats retain their short per-request context. Group gates append once,
    // independent of queue priority and of the raw store's capacity.
    if (!/^(qq:[^:]+:friend|ob11:[^:]+:private):/.test(groupId)) {
      let history = this.gateHistories.get(groupId);
      if (!history) this.gateHistories.set(groupId, history = new GateHistory());
      history.append(message);
    }
    const observing = this.ports.gateOnly?.(groupId) !== undefined;
    if (observing) this.repeater.interrupt(groupId);
    const previous = observing ? undefined : this.repeater.observe(message);
    if (message.isSelf) return { status: 'self' };
    this.order.set(message,++arrival);
    if(drawAccess)this.drawingAccess.set(message,drawAccess);
    if (prepare) this.preparations.set(message,prepare);
    if (message.mentionedBot || message.explicit) {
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

  get busy() { return !!this.windows.size || this.scheduler.busy; }

  // Commands never enter the message store, model histories or batch window.
  private enqueueCommand(message:Message,command:Command,drawAccess?:DrawAccess) {
    const {groupId,id}=message;
    return this.scheduler.enqueue('command',groupId,[id],async signal=>{
      if (this.ports.gateOnly?.(groupId)!==undefined) return 'observed';
      const result=await executeCommand(command,message,{
        models:this.ports.models,
        onlineSince:this.ports.onlineSince?.() ?? this.startedAt,
        drawingConfigured:this.drawings.configured,endpoints:this.drawings.endpoints,drawAccess,
      },signal);
      signal.throwIfAborted();
      if (!Array.isArray(result)) return this.submitDrawing(result,drawAccess,signal);
      const segments=result;
      if (!segments.length) return 'skipped';
      if (this.ports.gateOnly?.(groupId)!==undefined) return 'observed';
      await this.ports.output.send({groupId,replyToId:id,sourceIds:[id],segments},signal);
      return 'replied';
    });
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
    const ticket=this.drawings.offer(prepared,allowed,async(image,jobSignal)=>{
      // Only model and transport work rejoins the serial scheduler. Rendering
      // takes place in the two independent endpoint workers.
      this.scheduler.enqueue('command',groupId,[id],async taskSignal=>{
        const abort=AbortSignal.any([taskSignal,jobSignal]);
        abort.throwIfAborted();
        if(!allowed())return 'skipped';
        if(!image) {
          await send([text('绘图任务未完成，请稍后再试。')],2,abort);
        } else {
          const segments:Segment[]=[];
          if(!model)segments.push(text(await say('finished',0,abort,image)));
          segments.push({type:'image',data:image});
          await send(segments,2,abort);
        }
        return 'replied';
      });
      await this.scheduler.idle();
    });
    if(ticket.status==='cooldown')return 'skipped';
    if(ticket.status==='unavailable'){
      await send([text(model?'指定的绘图模型暂不可用。':'默认绘图服务尚未配置，暂时无法画图。')],1,signal);
    } else if(ticket.status==='full') {
      const reason=await say('full',this.config.drawing.maxWaiting,signal);
      await send([text(reason)],1,signal,true);
    } else if(ticket.status==='accepted') {
      try {
        if(loadReference){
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

  async flush() {
    for (const groupId of this.windows.keys()) this.flushGroup(groupId);
    await this.scheduler.idle();
    await this.drawings.idle();
  }

  cancelGroups(matches: (groupId: string) => boolean) {
    this.repeater.clear(matches);
    for (const groupId of this.windows.keys()) if (matches(groupId)) this.takeWindow(groupId);
    this.drawings.cancelGroups(matches);
    this.scheduler.cancelAll(matches);
  }

  // A disconnected transport cannot deliver replies. Drop its windows before stopping Pi.
  async stop() {
    this.cancelGroups(() => true);
    await this.scheduler.idle();
  }

  proposeMemory(groupId: string, sourceIds: string[]) {
    if (!sourceIds.length || sourceIds.length > this.config.maxBatch) throw new RangeError('Invalid memory batch.');
    const triggers = sourceIds.map(id => {
      const message = this.messages.get(groupId, id);
      if (!message) throw new BridgeError('UNKNOWN_SOURCE', 'Memory source not found in group.');
      return message;
    });
    return this.scheduler.enqueue('memory', groupId, [...sourceIds], async signal => {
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
    if (triggers) return this.enqueue('batch', triggers);
  }

  private enqueue(kind: 'direct' | 'batch', batch: Pending[]) {
    const groupId = batch[0]!.message.groupId;
    return this.scheduler.enqueue(kind, groupId, batch.map(item => item.message.id), async signal => {
      const covered = new Set<Message>();
      let repeated = false;
      for (const item of batch) {
        if (!item.previous || this.ports.gateOnly?.(groupId) !== undefined) continue;
        const reply = await this.repeater.match(item, signal);
        if (!reply) continue;
        signal.throwIfAborted();
        covered.add(item.previous);
        covered.add(item.message);
        if (reply !== 'continued' && this.ports.gateOnly?.(groupId) === undefined) {
          await this.ports.output.send(reply, signal);
          repeated = true;
        }
      }
      // If one speaker repeated the text before another joined, the earlier
      // copies belong to the same run. Never infer image equality from a caption.
      for (let i = batch.length - 1; i > 0; i--) {
        const { message, previous } = batch[i]!;
        if (previous && !message.attachments.length && covered.has(message)) covered.add(previous);
      }
      for (const message of covered) this.drawingAccess.delete(message);
      const triggers = batch.map(item => item.message).filter(m => !covered.has(m));
      if (!triggers.length) return repeated ? 'replied' : 'skipped';
      const last = triggers.at(-1)!;
      const ids = triggers.map(m => m.id);
      for (const message of triggers) {
        const parent = this.imageParent(message);
        if (parent) await this.prepareOnce(parent,signal);
        if (this.preparations.has(message)) await this.prepareOnce(message,signal);
      }
      // Read through the last trigger, not through the end of the queue at execution time.
      const limit = this.config.recentMessages;
      const recent = limit === 0 ? [] : this.messages.recent(last.groupId, last.id, limit + ids.length)
        .filter(m => !ids.includes(m.id)).slice(-limit);
      try {
        return await this.chat({ kind, triggers, recent }, last, signal);
      } finally {
        // Release download URLs and references to parent messages after routing.
        for(const m of triggers)this.drawingAccess.delete(m);
      }
    });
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

  private async prepareOnce(message:Message,signal:AbortSignal) {
    const fn=this.preparations.get(message);
    if (!fn) return;
    this.preparations.delete(message);
    signal.throwIfAborted();
    await fn(message,signal);
    signal.throwIfAborted();
    this.gateHistories.get(message.groupId)?.refresh(message);
  }

  private async chat(context: ContextInput, last: Message, signal: AbortSignal): Promise<Outcome> {
    const { models, search, profiles, capabilities, output } = this.ports;
    // Capture the policy before the call. A positive decision in observation mode is terminal,
    // including direct mentions and requests for retrieval.
    const gateGroup = this.ports.gateOnly?.(last.groupId);
    const gateHistory = this.gateHistories.get(last.groupId);
    context.profileEnabled=this.ports.profileEnabled?.(last.groupId);
    context.detailEnabled=gateGroup===undefined && !!this.ports.inspect;
    context.webEnabled=gateGroup===undefined && !!this.ports.web;
    context.drawEnabled=gateGroup===undefined && (this.ports.canDraw?.(last.groupId)??true)
      && this.drawings.regularAvailable;
    const sources=context.detailEnabled
      ? imageSources(context.triggers,context.recent ?? [],m=>this.imageParent(m)) : [];
    const imageOptions=sources.length ? sources.map(s=>s.option) : undefined;
    const topicOwner=last.userId;
    const topics=gateGroup===undefined && context.profileEnabled ? profiles?.topics?.(last.groupId,topicOwner) : undefined;
    const recentTopics=topics?.length ? topics : undefined;
    const gate = await models.ask('interest', { ...context, gateHistory, imageOptions, recentTopics }, signal, gateGroup);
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
    if (!decision.reply) return 'skipped';

    if(decision.focus?.length && context.triggers.length>1) {
      const selected=new Set(decision.focus.map(i=>gate.sourceIds[i]));
      const focused=context.triggers.filter(m=>selected.has(m.id));
      if(focused.length){context.triggers=focused;last=focused.at(-1)!;}
    }
    if (this.ports.inspect && context.detailEnabled) {
      const plan=planImages(sources,decision.imageQuery,context.triggers);
      if (plan.action==='inspect') await this.prepareOnce(plan.message,signal);
      if (plan.action!=='skip' || sources.some(s=>s.trigger && context.triggers.includes(s.trigger))) {
        context.detail=await this.ports.inspect(last,plan,signal);
      }
    }

    if (decision.webQuery != null && context.webEnabled && this.ports.web) {
      signal.throwIfAborted();
      context.web=await this.ports.web(last.groupId,decision.webQuery,signal);
    }
    if (decision.needRag && search && models.roleReady('rag')) {
      const plan = await models.ask('rag', context, signal);
      const query = plan.text.trim().slice(0, 256);
      if (query) context.evidence = await search.search(last.groupId, query, signal);
    }
    // A mixed batch may have been narrowed to a different speaker after the
    // gate. Member-local references are valid only for the original speaker.
    const recentRefs=last.userId===topicOwner
      ? recentTopics?.filter(t=>decision.recentRefs?.includes(t.ref)).map(t=>t.ref) : undefined;
    context.profile = await profiles?.get(last.groupId, last.userId,
      context.profileEnabled ? (decision.needRag ? 2 : 1) : (decision.needRag ? 1 : 0),last.text,recentRefs);
    // Main has its own append-only history. Do not send the unfiltered recent ring,
    // interest decisions, profile snapshots or detail prompts as durable history.
    let history=this.mainHistories.get(last.groupId);
    if(!history)this.mainHistories.set(last.groupId,history=new GateHistory('main'));
    history.admit(context.triggers,this.order.get(last)!);
    if(context.drawEnabled){
      context.drawOptions=context.triggers.flatMap((m,source)=>{
        if(m.clipped || m.isSelf || !m.text.trim() || ['@','〔引用消息〕','〔聊天记录〕'].includes(m.text.trim()))return [];
        const access=this.drawingAccess.get(m);
        const reference=access?.referenceKind ?? (access?.loadReference?'quote':
          m.unresolvedQuote || m.attachments.some(isImage)?'missing':'none');
        return [{source,reference}];
      });
    }
    const result = await models.ask('main', {...context,recent:[],mainHistory:history}, signal);
    const answer = result.answer ?? structured(result.text, answerSchema, true);
    suggest(answer.profileHints,result.sourceIds);
    if(answer.draw){
      const {source,mode,prompt}=answer.draw;
      const trigger=context.triggers[source];
      if(!context.drawEnabled || !trigger || trigger.id!==result.sourceIds[source] ||
          !context.drawOptions?.some(o=>o.source===source))throw new BridgeError('CAPABILITY_DENIED','Invalid drawing source.');
      signal.throwIfAborted();
      return this.submitDrawing({groupId:trigger.groupId,messageId:trigger.id,userId:trigger.userId,prompt},
        this.drawingAccess.get(trigger),signal,{ack:answer.text,history,mode});
    }
    const segments: Segment[] = [{ type: 'text', text: answer.text }];
    if (answer.request) {
      if (!capabilities) throw new BridgeError('CAPABILITY_DENIED', 'No capability runner.');
      const asset = await capabilities.run(last.groupId, answer.request, signal);
      segments.push({ type: 'asset', asset });
    }
    signal.throwIfAborted();
    const receipt = await output.send({ groupId: last.groupId, replyToId: last.id, sourceIds: result.sourceIds, segments }, signal);
    signal.throwIfAborted();
    history.append(messageSchema.parse({groupId:last.groupId,id:receipt?.id ?? 'sent-'+randomUUID(),userId:this.config.botId,
      isSelf:true,replyToId:last.id,text:answer.text}));
    return 'replied';
  }
}
