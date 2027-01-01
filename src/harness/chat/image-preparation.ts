import { mediaType } from '../../shared/content.js';
import { untilAborted } from '../../shared/abort.js';
import { maxVisionRequests } from '../../shared/model-contract.js';
import { BridgeError } from '../../shared/errors.js';
import type { Message } from '../contracts.js';
import type { Conversations } from './conversations.js';
import { isImage } from '../image-query.js';
import { maxWaiting, type HarnessPorts, type Prepare } from '../ports.js';
import { currentOrigin,currentTurnId,messageOrigin,withOrigin } from '../turn.js';
import { Scheduler, type Task } from '../scheduler.js';

// One owner of pending image loaders and the shared in-flight operation.
export class ImagePreparation {
  readonly scheduler: Scheduler;
  private readonly preparing = new WeakMap<Message, {
    done:Promise<Pick<Task,'error'>>;
    complete:()=>void;
  }>();
  private readonly preparations = new WeakMap<Message, Prepare>();

  constructor(
    private readonly history: Pick<Conversations, 'messages' | 'refresh'>,
    onTask: HarnessPorts['onTask'],
  ) {
    this.scheduler = new Scheduler(
      (task) => onTask?.({ ...task, id: 'vision-' + task.id }),
      maxVisionRequests,
    );
  }

  register(message: Message, loader: Prepare) {
    this.preparations.set(message, loader);
  }

  async prerequisites(messages: Message[], signal: AbortSignal) {
    const needed = new Set<Message>();
    for (const message of messages) {
      const parent = this.imageParent(message);
      if (parent && this.preparations.has(parent)) needed.add(parent);
      if (this.preparations.has(message)) {
        if (message.attachments.some(a=>isImage(a) || mediaType(a.kind)==='voice')) needed.add(message);
        else await this.prepare(message, signal);
      }
    }
    return needed;
  }

  imageParent(message: Message) {
    // A quoted drawing belongs to the bot's reply, even if the original
    // request included a different picture as a reference.
    if (message.replyToId && message.quoteSourceId) {
      const reply = this.history.messages.get(message.groupId, message.replyToId);
      if (reply?.isSelf && reply.attachments.some(isImage)) return reply;
    }
    let id = message.quoteSourceId ?? message.replyToId;
    // Only walk explicit links in this conversation. A bot reply can in turn
    // refer to a user who quoted a photo or a previous answer.
    for (let depth = 0; id && depth < 4; ++depth) {
      const source = this.history.messages.get(message.groupId, id);
      if (!source || source === message) return;
      if (source.attachments.some(isImage)) return source;
      id = source.quoteSourceId ?? source.replyToId;
    }
  }

  private track(message:Message,done:Promise<Task>) {
    // A batch owns the worker slot, each image owns its readiness. The
    // terminal task still wakes readers if a later image never starts.
    let complete!:()=>void;
    const ready=new Promise<Pick<Task,'error'>>(resolve=>{complete=()=>resolve({});});
    const pending=Promise.race([ready,done]).finally(()=>{
      if (this.preparing.get(message)?.done===pending) this.preparing.delete(message);
    });
    this.preparing.set(message,{done:pending,complete});
  }

  scheduleTurn(group:string,ids:string[],needed:Set<Message>,resume:()=>void) {
    if (this.scheduler.pendingCount>=maxWaiting) return false;
    const {done}=this.scheduler.schedule('memory',group,ids,async signal=>{
      for (const m of needed) await this.prepare(m,signal,true);
      signal.throwIfAborted();
      resume();
      return 'observed';
    }, {turnId:currentTurnId()});
    // Explicit lookups can join an automatic batch even when the last
    // waiting slot has since been taken by another conversation.
    for (const m of needed) if (!this.preparing.has(m)) this.track(m,done);
    return true;
  }

  describeLater(message: Message) {
    if (
      !this.preparations.has(message) ||
      this.preparing.has(message) ||
      this.scheduler.pendingCount >= maxWaiting
    )
      return;
    const { done } = this.scheduler.schedule('memory', message.groupId, [message.id], async (signal) => {
      await this.prepare(message, signal);
      return 'observed';
    }, {turnId:currentTurnId()});
    this.track(message,done);
  }

  async prepareOnce(message: Message, signal: AbortSignal) {
    // A lookup can leave while a shared caption continues. If the background
    // attempt failed, multiple readers still share a single retry.
    for (let attempt=0; attempt<2; attempt++) {
      signal.throwIfAborted();
      if (!this.preparations.has(message)) return;
      this.describeLater(message);
      const pending=this.preparing.get(message);
      if (!pending) throw new BridgeError('BUSY','Media preparation queue is full.');
      const task=await untilAborted(signal,()=>pending.done);
      signal.throwIfAborted();
      if (!this.preparations.has(message)) return;
      if (attempt===1) throw new BridgeError(task.error ?? 'IMAGE_PREPARE', 'Image preparation failed.');
    }
  }

  async prepare(message: Message, signal: AbortSignal, forTurn=false) {
    const fn = this.preparations.get(message);
    if (!fn) return;
    signal.throwIfAborted();
    try {
      const origin=currentOrigin();
      await withOrigin(origin?.users.length ? origin : messageOrigin([message],origin?.trigger??'memory'),
        ()=>fn(message,signal));
    } catch (error) {
      signal.throwIfAborted();
      // Only the foreground turn can continue with a missing caption.
      // Explicit lookups retain their own retry and cancellation semantics.
      if (!forTurn || !message.attachments.some(isImage) ||
          (error instanceof BridgeError && ['CANCELLED','QQ_DENIED','TOOL_POLICY_CHANGED'].includes(error.code)))
        throw error;
      for (const asset of message.attachments) if (isImage(asset)) asset.description??='图片识别失败';
    }
    signal.throwIfAborted();
    this.preparations.delete(message);
    this.history.refresh(message);
    this.preparing.get(message)?.complete();
  }
}
