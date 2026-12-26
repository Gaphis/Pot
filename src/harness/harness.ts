import { BridgeError } from '../shared/errors.js';
import type { DocumentSource } from '../shared/documents.js';
import { permitted } from './tool-policy.js';
import { reviewedOutput } from './chat/outbound.js';
import { addressed } from './chat/model-failure.js';
import { ChatReplies } from './chat/replies.js';
import { CommandHandler } from './chat/command-handler.js';
import { parseCommand, type DrawAccess } from './commands.js';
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
  private readonly withdrawn=new Set<string>();
  private readonly commandIds = new Set<string>();
  private readonly conversations: Conversations;
  private readonly images: ImagePreparation;
  private readonly commands: CommandHandler;
  private readonly groupMemory: GroupMemory;
  private readonly batches: MessageBatches;
  private readonly timers: ScheduledReplies;
  readonly delegations: Delegations;
  readonly drawings: DrawingQueues;

  constructor(
    private readonly config: Config,
    private readonly ports: HarnessPorts,
  ) {
    ports = {...ports,output:reviewedOutput(config.tools,ports)};
    this.conversations = new Conversations(config.botId, ports);
    this.delegations = new Delegations(ports.onTask, ports.onProgress);
    this.drawings = ports.drawings ?? new DrawingQueues(config.drawing, ports.draw);
    this.images = new ImagePreparation(this.conversations, ports.onTask);
    this.timers = new ScheduledReplies(ports, this.background, this.conversations);
    const drawing = new DrawingHandler(config, ports, this.drawings, this.conversations, this.images);
    this.commands = new CommandHandler(ports, drawing, this.delegations);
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
    this.batches = new MessageBatches(config, ports, this.conversations, this.images, (turn, signal) =>
      gate.run(turn, signal, (group, id, run) => {
        if (this.scheduler.pendingCount >= maxWaiting) this.batches.overloaded(group);
        else this.scheduler.schedule('direct', group, [id], run, {captured:true});
      }),
    );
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
  get mentions() {
    return this.ports.mentions;
  }
  get scheduler() {
    return this.batches.scheduler;
  }
  get repeater() {
    return this.batches.repeater;
  }
  get background() {
    return this.delegations.scheduler;
  }
  get busy() {
    return (
      this.batches.busy ||
      this.background.busy ||
      this.images.scheduler.busy ||
      !!this.mentions?.scheduler.busy
    );
  }

  receive(input: unknown, prepare?: Prepare, drawAccess?: DrawAccess, documents?:readonly DocumentSource[]) {
    const message = messageSchema.parse(input);
    const { groupId } = message;
    message.isSelf ||= message.userId === this.config.botId;
    const key = JSON.stringify([groupId, message.id]);
    if (this.withdrawn.has(key) || this.commandIds.has(key)) return { status: 'duplicate' };
    const command = parseCommand(message);
    if (command) {
      if (message.isSelf) return { status: 'self' };
      if (this.messages.get(groupId, message.id)) return { status: 'duplicate' };
      this.delegations.interrupt(groupId);
      this.repeater.interrupt(groupId);
      this.commandIds.add(key);
      if (this.commandIds.size > 2048) this.commandIds.delete(this.commandIds.values().next().value!);
      if (this.ports.gateOnly?.(groupId) !== undefined) return { status: 'observed' };
      if (this.batches.full(groupId)) return this.batches.overloaded(groupId);
      return {
        status: 'queued',
        taskId: this.commands.enqueue(this.scheduler, message, command, drawAccess),
      };
    }
    if (!this.conversations.append(message)) return { status: 'duplicate' };
    if (this.ports.documents && !message.isSelf && this.ports.gateOnly?.(groupId)===undefined &&
        (this.ports.canReply?.(groupId)??true)) {
      const read=permitted(this.config.tools,groupId,'document_read',this.ports.models.mainModelKey);
      this.ports.documents.observe(message,read ? documents??[] : []);
    }
    if (!message.isSelf && this.delegations.observe(message)) {
      message.noRepeat=true;
      this.repeater.interrupt(groupId);
      return {status:'observed'};
    }
    return this.batches.accept(message, prepare, drawAccess);
  }

  // A disabled model never sees this message. Use the normal queue so a
  // withdrawal, disconnect or permission change can still cancel the notice.
  modelUnavailable(message:Message) {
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

  withdraw(groupId:string,messageId:string,userId?:string) {
    this.groupMemory.withdraw(groupId);
    const {ids,mayContain:inMemory}=this.conversations.withdraw(groupId,messageId);
    const mayContain=(trigger:string)=>inMemory(trigger) ||
      !!this.ports.archive?.references(groupId,trigger,messageId);
    for (const id of ids) {
      this.delegations.withdraw(groupId,id);
      this.ports.documents?.withdraw(groupId,id);
      this.withdrawn.add(JSON.stringify([groupId,id]));
      if (this.withdrawn.size>4096) this.withdrawn.delete(this.withdrawn.values().next().value!);
      this.batches.withdraw(groupId,id,mayContain);
      this.mentions?.scheduler.cancelSource(groupId,id,mayContain,true);
      this.images.scheduler.cancelSource(groupId,id);
      this.background.cancelSource(groupId,id,mayContain,true);
      this.drawings.withdraw(groupId,id);
    }
    if (userId) this.ports.schedules?.withdraw(groupId,messageId,userId);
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
      await Promise.all([this.images.scheduler.idle(), this.mentions?.scheduler.idle()]);
    } while (this.batches.busy || this.images.scheduler.busy || this.mentions?.scheduler.busy);
    await Promise.all([this.background.idle(), this.drawings.idle()]);
    // A delivered drawing may have queued a silent fallback description.
    await this.images.scheduler.idle();
  }

  cancelGroups(matches: (groupId: string) => boolean, preserveDrawings = false) {
    this.groupMemory.cancel(matches);
    this.ports.documents?.clear(matches);
    this.batches.cancel(matches);
    if (!preserveDrawings) this.drawings.cancelGroups(matches);
    this.images.scheduler.cancelAll(matches);
    this.mentions?.scheduler.cancelAll(matches);
    this.background.cancelAll(matches);
  }

  // A disconnected transport cannot deliver replies. Drop its windows before stopping Pi.
  async stop(preserveDrawings = false) {
    this.cancelGroups(() => true, preserveDrawings);
    await Promise.all([
      this.scheduler.idle(),
      this.images.scheduler.idle(),
      this.background.idle(),
      this.mentions?.scheduler.idle(),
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
