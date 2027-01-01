import { activityInstruction,activityContext } from './tools/activity.js';
import { channelFor } from '../shared/channel.js';
import type { ActivityAction } from './activities.js';
import { currentTurnId,messageOrigin } from './turn.js';
import { TaskAgents } from './tasks/agent.js';
import { mainTools } from './main-tools.js';
import { sourceKey } from '../shared/storage.js';
import { BridgeError } from '../shared/errors.js';
import type { DocumentSource } from '../shared/documents.js';
import { toolModel, permitted } from './tool-policy.js';
import { mentionsOnly } from './interest-policy.js';
import { reviewedOutput } from './chat/outbound.js';
import { addressed } from './chat/model-failure.js';
import { ChatReplies } from './chat/replies.js';
import { toolStatus } from './chat/tool-status.js';
import { CommandHandler } from './chat/command-handler.js';
import { routeCommand, type DrawAccess } from './commands.js';
import { messageSchema, type Config, type Message } from './contracts.js';
import { Conversations } from './chat/conversations.js';
import { Delegations } from './delegations.js';
import { DrawingHandler } from './chat/drawing-handler.js';
import { DrawingQueues } from './drawings.js';
import { ImagePreparation } from './chat/image-preparation.js';
import { GroupMemory } from './chat/group-memory.js';
import { InterestGate } from './chat/interest-gate.js';
import { MessageBatches } from './chat/message-batches.js';
import { maxWaiting, type HarnessPorts, type Prepare } from './ports.js';
import { Retrieval } from './chat/retrieval.js';
import { ScheduledReplies } from './chat/scheduled-replies.js';
import type { TimedJob } from './scheduled-tasks.js';

// One composition per live connection. Reconnection may carry conversation
// history forward, but queues and cancellation signals belong to this instance.
export class Harness {
  private readonly forwards=new WeakMap<Message,import('../shared/tool-services.js').ForwardSource>();
  private readonly withdrawn=new Set<string>();
  private readonly commandIds = new Set<string>();
  private readonly conversations: Conversations;
  private readonly images: ImagePreparation;
  private readonly commands: CommandHandler;
  private readonly groupMemory: GroupMemory;
  private readonly batches: MessageBatches;
  private readonly timers: ScheduledReplies;
  readonly agents:TaskAgents;
  readonly delegations: Delegations;
  readonly drawings: DrawingQueues;

  constructor(
    private readonly config: Config,
    private readonly ports: HarnessPorts,
  ) {
    this.ports = {...ports,forwardFor:m=>this.forwards.get(m),output:reviewedOutput(config.tools,ports)};
    ports=this.ports;
    this.conversations = new Conversations(config.botId, ports);
    this.agents=new TaskAgents(config.tools,ports.models,ports.taskTypes??[],(ports.tools??mainTools).agentDefaults(),config.background,ports.onProgress,ports.connectionBudget);
    this.delegations = new Delegations(ports.onTask,ports.onProgress,this.agents,ports.ledger,config.background);
    this.background.holdMemoryUntil(() => ports.models.memoryRetryAt ?? 0);
    this.drawings = ports.drawings ?? new DrawingQueues(config.drawing, ports.draw);
    this.images = new ImagePreparation(this.conversations, ports.onTask);
    this.images.scheduler.configure(config.background.media);
    this.timers = new ScheduledReplies(ports, this.background, this.conversations,this.agents,config.tools);
    const drawing = new DrawingHandler(config, ports, this.drawings, this.conversations, this.images,this.agents);
    this.commands = new CommandHandler(ports, drawing, this.delegations,
      (message,access)=>toolStatus(message,config,ports,this.drawings,access));
    const retrieval = new Retrieval(ports, this.images, this.delegations, config.tools);
    const chat = new ChatReplies(
      ports,
      this.conversations,
      this.delegations,
      retrieval,
      drawing,
      this.timers,
    );
    this.groupMemory = new GroupMemory(config.tools, ports, this.background);
    const gate = new InterestGate(
      config, ports, this.conversations, this.images, this.drawings,
      (turn, signal) => chat.respond(turn, signal),
      this.groupMemory,
    );
    this.batches = new MessageBatches(config, ports, this.conversations, this.images,
      (turn,signal)=>gate.run(turn,signal));
  }

  updateLimits() {
    const {parallel,external,media}=this.config.background;
    this.agents.resize();
    this.background.configure(parallel,external);
    this.images.scheduler.configure(media);
  }

  queueStatus() {
    return {accepted:this.delegations.accepted,connections:this.agents.connections,
      unconfirmedCloses:this.agents.unconfirmedCloses,ordinary:this.background.occupancy(),
      external:this.background.occupancy(true),media:this.images.scheduler.occupancy()};
  }

  get messages() {
    return this.conversations.messages;
  }
  get mainHistories() {
    return this.conversations.main;
  }
  get gateHistories() {
    return this.conversations.gates;
  }
  get scheduler() {
    return this.batches.scheduler;
  }
  get repeater() {
    return this.batches.repeater;
  }
  // Reviews run behind the current caption, never inline on the reply path.
  async reviewMedia<T>(message:Message,review:(signal:AbortSignal)=>Promise<T|undefined>) {
    const queue=this.images.scheduler;
    if (queue.pendingCount>=maxWaiting) return;
    let value:T|undefined;
    const task=queue.schedule('memory',message.groupId,[message.id],async signal=>{
      value=await review(signal);
      return value===undefined ? 'skipped' : 'observed';
    },{turnId:currentTurnId(),origin:messageOrigin([message],'memory')});
    return (await task.done).state==='completed' ? value : undefined;
  }

  get background() {
    return this.delegations.scheduler;
  }
  get busy() {
    return (
      this.batches.busy ||
      this.background.busy ||
      this.images.scheduler.busy
    );
  }

  receive(input: unknown, prepare?: Prepare, drawAccess?: DrawAccess, documents?:readonly DocumentSource[],
      forward?:import('../shared/tool-services.js').ForwardSource):
      {status:string;taskId?:string;turnId?:string;action?:'merged'|'cancel'} {
    const message = messageSchema.parse(input);
    const { groupId } = message;
    message.isSelf ||= message.userId === this.config.botId;
    const key=sourceKey(groupId,message.id);
    if (this.withdrawn.has(key) || this.commandIds.has(key)) return { status: 'duplicate' };
    const command = routeCommand(message);
    if (command) {
      if (message.isSelf) return { status: 'self' };
      if (this.messages.get(groupId, message.id)) return { status: 'duplicate' };
      this.delegations.interrupt(groupId);
      this.repeater.interrupt(groupId);
      this.commandIds.add(key);
      if (this.commandIds.size > 2048) this.commandIds.delete(this.commandIds.values().next().value!);
      if (command==='ignored' || this.ports.gateOnly?.(groupId) !== undefined) return { status: 'observed' };
      if (this.batches.full(groupId)) return this.batches.overloaded(groupId);
      return {
        status: 'queued',
        taskId: this.commands.enqueue(this.scheduler, message, command, drawAccess),
      };
    }
    // Only a verified self message in this room can accelerate a quote.
    // Do not count it as a real @ or give it an unconditional reply.
    delete message.repliesToBot;
    if (channelFor(groupId).resolveQuotes && !message.isSelf && message.replyToId && !message.mentionTarget) {
      const parent=this.messages.get(groupId,message.replyToId);
      if (parent?.isSelf || (!parent && this.ports.archive?.quote(message)?.self)) message.repliesToBot=true;
    }
    const action=this.ports.activities && activityInstruction(message);
    if (action) {
      message.noRepeat=true;
      this.repeater.interrupt(groupId);
      if (!this.conversations.append(message)) return {status:'duplicate'};
      return this.participate(message,action);
    }
    if (forward) this.forwards.set(message,forward);
    if (!this.conversations.append(message)) return { status: 'duplicate' };
    if (this.ports.documents && !message.isSelf && this.ports.gateOnly?.(groupId)===undefined &&
        (this.ports.canReply?.(groupId)??true)) {
      const read=permitted(this.config.tools,groupId,'document_read',toolModel(this.ports.models));
      this.ports.documents.observe(message,read ? documents??[] : []);
    }
    const update=!message.isSelf && this.delegations.observe(message);
    if (update) {
      message.noRepeat=true;
      this.repeater.interrupt(groupId);
      return {status:'observed',...update};
    }
    return this.batches.accept(message, prepare, drawAccess);
  }

  private participate(message:Message,action:ActivityAction) {
    const {groupId,id}=message;
    const {activities,models,tools}=this.ports;
    const allowed=()=>this.ports.gateOnly?.(groupId)===undefined && this.ports.canReply?.(groupId)!==false &&
      (message.mentionedBot || !mentionsOnly(this.config,groupId)) && !this.withdrawn.has(sourceKey(groupId,id));
    if (!activities || !allowed()) return {status:'observed'};
    const context={kind:'direct' as const,triggers:[message],activities:activityContext(activities,message)};
    const registry=(tools??mainTools).resolve(context,this.config.tools,()=>toolModel(models));
    if (!registry.has('group_activity')) return {status:'observed'};
    const item=context.activities[0]!;
    if (action.action==='join' && (item.detail.kind==='poll' ? !action.choice || action.choice>item.detail.options.length : !!action.choice))
      return {status:'observed'};
    const invocation=registry.bind({name:'group_activity',arguments:action});
    const taskId=this.scheduler.enqueue('command',groupId,[id],async signal=>{
      if (!allowed() || !invocation.active()) return 'skipped';
      const result=await invocation.invoke({groupId,triggers:[message],allowed,signal,host:{phase:'activity',activities}});
      if (result.kind!=='deliver' || !message.mentionedBot) return 'observed';
      await this.ports.output.send({groupId,replyToId:id,sourceIds:[id],segments:result.segments},signal,()=>{
        if (!allowed() || !invocation.active()) throw new BridgeError('QQ_DENIED','Activity access revoked.');
      });
      return 'replied';
    });
    return {status:'queued',taskId};
  }

  // A disabled model never sees this message. Use the normal queue so a
  // withdrawal, disconnect or permission change can still cancel the notice.
  modelUnavailable(message:Message) {
    if (!message.mentionedBot && mentionsOnly(this.config,message.groupId)) return;
    const notify=this.ports.notifyModelUnavailable;
    if (!notify || !addressed([message]) || this.scheduler.pendingCount>=maxWaiting) return;
    this.scheduler.enqueue('direct',message.groupId,[message.id],async signal=>{
      await notify(message,signal);
      return 'observed';
    });
  }

  runScheduled(job: TimedJob, signal: AbortSignal, save: (text: string) => void, beginEffect?:()=>void) {
    return this.timers.run(job, signal, save, beginEffect);
  }

  // A missing link can arrive after its child was admitted. The archive
  // knows scoped digests, while queued work still owns platform IDs.
  purgeSources(groupId:string,sources:readonly string[]) {
    // A root and its descendants may be delivered in different receipt
    // batches. A live withdrawal already scrubbed both timelines and
    // cancelled work by arrival order. Never run the broad fallback again.
    const keys=new Set(sources.filter(key=>!this.withdrawn.has(key)));
    this.agents.revoke(groupId,keys);
    if (!keys.size) return [];
    const live=this.messages.matchingSources?.(groupId,keys)??[];
    for (const id of live) {
      if (!keys.has(sourceKey(groupId,id))) continue;
      for (const removed of this.withdraw(groupId,id)) keys.delete(sourceKey(groupId,removed));
    }
    if (keys.size) {
      const {affected,removed}=this.conversations.purgeHistory(groupId,keys);
      // Only a source genuinely outside the live ring lacks a reliable
      // arrival cutoff for an in-flight prompt or detached tool view.
      if (affected) this.cancelGroups(group=>group===groupId);
      if (removed.length) {
        this.cancelSources(groupId,new Set(removed),()=>true);
        live.push(...removed);
      }
    }
    return live;
  }

  withdraw(groupId:string,messageId:string,userId?:string) {
    this.agents.revoke(groupId,new Set([sourceKey(groupId,messageId)]));
    this.groupMemory.withdraw(groupId);
    const replayed=this.withdrawn.has(sourceKey(groupId,messageId));
    const {ids,mayContain:inMemory}=this.conversations.withdraw(groupId,messageId,replayed);
    const mayContain=(trigger:string)=>inMemory(trigger) ||
      !!this.ports.archive?.references(groupId,trigger,messageId);
    this.cancelSources(groupId,ids,mayContain,messageId);
    if (userId) this.ports.schedules?.withdraw(groupId,messageId,userId);
    return ids;
  }

  private cancelSources(groupId:string,ids:ReadonlySet<string>,mayContain:(trigger:string)=>boolean,root?:string) {
    const keys=new Set([...ids].map(id=>sourceKey(groupId,id)));
    this.agents.revoke(groupId,keys);
    this.ports.ledger?.revoke(groupId,[...keys]);
    for (const id of ids) {
      this.delegations.withdraw(groupId,id);
      this.ports.documents?.withdraw(groupId,id);
      this.withdrawn.add(sourceKey(groupId,id));
      if (this.withdrawn.size>4096) this.withdrawn.delete(this.withdrawn.values().next().value!);
      this.images.scheduler.cancelSource(groupId,id);
      this.background.cancelSource(groupId,id,mayContain,true);
      this.drawings.withdraw(groupId,id);
    }
    // Check the entire withdrawal before considering one clean replacement.
    this.batches.withdraw(groupId,ids,mayContain);
    const descendants=[...ids].filter(id=>id!==root);
    if (descendants.length) this.ports.schedules?.withdrawLinked(groupId,descendants.map(id=>sourceKey(groupId,id)),descendants);
  }

  forget(groupId: string) {
    this.delegations.interrupt(groupId);
    this.cancelGroups((group) => group === groupId);
    this.conversations.forget(groupId);
  }

  async flush() {
    // A gate already running at flush time can still create a supplement window.
    do {
      this.batches.flush();
      await this.scheduler.idle();
      await this.images.scheduler.idle();
    } while (this.batches.busy || this.images.scheduler.busy);
    // A committed profile page can enqueue the next page in its completion handler.
    do { await Promise.all([this.background.idle(), this.drawings.idle()]); }
    while (this.groupMemory.busy);
    // A delivered drawing may have queued a silent fallback description.
    await this.images.scheduler.idle();
  }

  cancelGroups(matches: (groupId: string) => boolean, reconnecting = false) {
    this.delegations.pages.clear(matches);
    this.agents.clear(matches,reconnecting?'draw':undefined);
    this.groupMemory.cancel(matches);
    this.ports.documents?.clear(matches);
    this.batches.cancel(matches,reconnecting);
    if (!reconnecting) this.drawings.cancelGroups(matches);
    this.images.scheduler.cancelAll(matches);
    this.background.cancelAll(matches);
  }

  // A disconnected transport cannot deliver replies. Drop its windows before stopping Pi.
  async stop(reconnecting = false) {
    this.cancelGroups(() => true, reconnecting);
    await Promise.all([
      this.scheduler.idle(),
      this.images.scheduler.idle(),
      this.background.idle(),this.agents.closed(),
    ]);
  }

  proposeMemory(groupId: string, sourceIds: string[]) {
    if (!sourceIds.length || sourceIds.length > this.config.maxBatch)
      throw new RangeError('Invalid memory batch.');
    const triggers = sourceIds.map((id) => {
      const message = this.messages.get(groupId, id);
      if (!message) throw new BridgeError('UNKNOWN_SOURCE', 'Memory source not found in group.');
      return message;
    });
    return this.background.enqueue('memory', groupId, [...sourceIds], async (signal) => {
      if (!this.ports.memory) throw new BridgeError('NO_WRITER', 'Memory writer unavailable.');
      const result = await this.ports.models.ask('memory', { kind: 'memory', triggers }, signal);
      if (!result.text.trim() || result.text.trim() === 'NONE') return 'skipped';
      await this.ports.memory.propose(groupId, result);
      return 'proposed';
    });
  }
}
