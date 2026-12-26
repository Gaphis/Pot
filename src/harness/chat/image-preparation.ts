import { untilAborted } from '../../shared/abort.js';
import { maxVisionRequests } from '../../shared/model-contract.js';
import { BridgeError } from '../../shared/errors.js';
import type { Message } from '../contracts.js';
import type { Conversations } from './conversations.js';
import { isImage } from '../image-query.js';
import { maxWaiting, type HarnessPorts, type Prepare } from '../ports.js';
import { Scheduler, type Task } from '../scheduler.js';

// One owner of pending image loaders and the shared in-flight operation.
export class ImagePreparation {
  readonly scheduler: Scheduler;
  private readonly preparing = new WeakMap<Message, Promise<Task>>();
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
        if (message.attachments.some(isImage)) needed.add(message);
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
    });
    const pending=done.finally(()=>{
      if(this.preparing.get(message)===pending)this.preparing.delete(message);
    });
    this.preparing.set(message,pending);
  }

  async prepareOnce(message: Message, signal: AbortSignal) {
    // A lookup can leave while a shared caption continues. If the background
    // attempt failed, multiple readers still share a single retry.
    for (let attempt=0; attempt<2; attempt++) {
      signal.throwIfAborted();
      this.describeLater(message);
      const pending=this.preparing.get(message);
      if (!pending) return this.prepare(message, signal);
      const task=await untilAborted(signal,()=>pending);
      signal.throwIfAborted();
      if (!this.preparations.has(message)) return;
      if (attempt===1) throw new BridgeError(task.error ?? 'IMAGE_PREPARE', 'Image preparation failed.');
    }
  }

  async prepare(message: Message, signal: AbortSignal) {
    const fn = this.preparations.get(message);
    if (!fn) return;
    signal.throwIfAborted();
    await fn(message, signal);
    signal.throwIfAborted();
    this.preparations.delete(message);
    this.history.refresh(message);
  }
}
