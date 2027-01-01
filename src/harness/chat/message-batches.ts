import { hasUserText, unsupportedMediaOnly, mediaType } from '../../shared/content.js';
import { BridgeError } from '../../shared/errors.js';
import { channelFor, isGroup } from '../../shared/channel.js';
import { Supplements } from './supplements.js';
import { toolModel, permitted } from '../tools.js';
import type { Config, Message } from '../contracts.js';
import type { DrawAccess } from '../commands.js';
import type { Conversations } from './conversations.js';
import type { ImagePreparation } from './image-preparation.js';
import { maxWaiting, type HarnessPorts, type Prepare, type Turn } from '../ports.js';
import { mentionsOnly } from '../interest-policy.js';
import { GroupRepeater, type Pending } from '../repeat.js';
import { currentTurnId,messageOrigin,withOrigin } from '../turn.js';
import { Scheduler, type Outcome } from '../scheduler.js';

type BatchPorts = Pick<HarnessPorts, 'archive' | 'onSkip' | 'onRepeatFailure' | 'onTask' | 'gateOnly' | 'output' | 'detailReady' | 'inspect' | 'repeatImage' | 'cachedEcho' | 'stickers' | 'models'>;
type Route = (turn: Turn, signal: AbortSignal) => Promise<Outcome>;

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

export class MessageBatches {
  readonly scheduler: Scheduler;
  readonly repeater: GroupRepeater;
  private readonly drawingAccess = new WeakMap<Message, DrawAccess>();
  private readonly windows = new Map<string, Window>();
  private readonly supplements: Supplements;
  private readonly waiting = new Map<string, WaitingBatch>();
  private readonly reconsider=new Map<string,(ids:ReadonlySet<string>,mayContain:(source:string)=>boolean)=>void>();
  private readonly turns = new WeakMap<Message, string>();
  private readonly queuedAt = new WeakMap<Message, number>();
  private readonly repeated = new WeakSet<Message>();

  constructor(
    private readonly config: Pick<
      Config,
      'interestGroups' | 'participation' | 'repeat' | 'windowMs' | 'directWindowMs' | 'maxDirectWaitMs' | 'maxWaitMs' | 'maxBatch' | 'recentMessages' | 'scheduling' | 'tools'
    >,
    private readonly ports: BatchPorts,
    private readonly history: Pick<Conversations, 'recent' | 'position' | 'messages'>,
    private readonly images: ImagePreparation,
    private readonly route: Route,
  ) {
    this.supplements = new Supplements(config, (kind, items, final) => {
      const group = items[0]!.message.groupId;
      if (this.full(group)) this.overloaded(group, items.length);
      else this.enqueue(kind, items, final, true);
    });
    this.repeater = new GroupRepeater(ports.repeatImage, config.participation?.quiet, config.repeat, ports.cachedEcho,
      ports.archive?.lastRepeat?.bind(ports.archive));
    this.scheduler = new Scheduler((task) => {
      if (
        task.kind === 'batch' &&
        task.state !== 'queued' &&
        this.waiting.get(task.groupId)?.id === task.id
      ) {
        this.waiting.delete(task.groupId);
      }
      ports.onTask?.(task);
    }, config.scheduling.parallelGroups);
  }

  get busy() {
    return !!this.supplements.size || !!this.windows.size || this.scheduler.busy;
  }
  flush() {
    this.supplements.flush();
    for (const group of this.windows.keys()) this.flushGroup(group, true);
  }
  cancel(matches: (group: string) => boolean, reconnecting=false) {
    for (const group of this.reconsider.keys()) if (matches(group)) this.reconsider.delete(group);
    this.repeater.clear(matches,reconnecting);
    this.supplements.cancel(matches);
    for (const group of this.windows.keys()) if (matches(group)) this.takeWindow(group);
    this.scheduler.cancelAll(matches);
  }

  withdraw(group:string,ids:ReadonlySet<string>,mayContain:(trigger:string)=>boolean) {
    this.repeater.interrupt(group);
    this.supplements.withdraw(group,ids);
    const remove=(items:Pending[])=>items.filter(item=>{
      if (item.previous && ids.has(item.previous.id)) item.previous=undefined;
      return !ids.has(item.message.id);
    });
    const window=this.windows.get(group);
    if (window) {
      window.triggers=remove(window.triggers);
      if (!window.triggers.length) this.takeWindow(group);
    }
    const waiting=this.waiting.get(group);
    if (waiting) {
      waiting.items=remove(waiting.items);
      if (waiting.items.length) this.scheduler.updateBatch(waiting.id,waiting.items.map(item=>item.message.id));
    }
    for (const id of ids) this.scheduler.cancelSource(group,id,mayContain);
    this.reconsider.get(group)?.(ids,mayContain);
  }

  full(group:string) {
    const total=this.scheduler.pendingCount+this.supplements.size;
    if (total>=maxWaiting) return true;
    const perRoom=maxWaiting/2;
    return total>=perRoom && isGroup(group) &&
      this.scheduler.pendingIn(group)+this.supplements.pendingIn(group)>=perRoom;
  }

  accept(message: Message, prepare?: Prepare, drawAccess?: DrawAccess) {
    const { groupId, userId } = message;
    // Admission limits apply to work, not to deduplication or the input history.
    if (!message.isSelf && !message.mentionedBot && mentionsOnly(this.config,groupId)) {
      this.repeater.interrupt(groupId);
      return {status:'observed'};
    }
    const direct = message.mentionedBot || message.explicit || !!message.repliesToBot;
    // Already in the conversation and gate history. An opaque recording
    // breaks repeat adjacency but cannot start a turn or reset the timer.
    if (!direct && isGroup(groupId) && !this.supplements.has(message) && !prepare && unsupportedMediaOnly(message)) {
      this.repeater.interrupt(groupId);
      return {status:'observed'};
    }
    if (
      !message.isSelf &&
      !this.supplements.has(message) &&
      this.full(groupId) &&
      (direct || !this.waiting.has(groupId))
    ) {
      return this.overloaded(groupId);
    }
    const observing = this.ports.gateOnly?.(groupId) !== undefined;
    if (observing) this.repeater.interrupt(groupId);
    const previous = observing ? undefined : this.repeater.observe(message);
    if (message.isSelf) return { status: 'self' };
    if (prepare) this.images.register(message, prepare);
    if (drawAccess) this.drawingAccess.set(message, drawAccess);
    if ((!previous || previous.userId === userId) && this.supplements.accept(message, direct)) return { status: 'buffered' };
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
    if ((previous && previous.userId !== userId && this.repeater.ready(groupId)) || window.triggers.length >= this.config.maxBatch) {
      return { status: 'queued', taskId: this.flushGroup(groupId) };
    }
    return { status: 'buffered' };
  }

  overloaded(groupId: string, count = 1) {
    this.repeater.interrupt(groupId);
    this.ports.onSkip?.(groupId, 'QUEUE_FULL', count);
    return { status: 'overloaded' };
  }

  private takeWindow(groupId: string) {
    const window = this.windows.get(groupId);
    if (!window) return;
    clearTimeout(window.idleTimer);
    clearTimeout(window.deadline);
    this.windows.delete(groupId);
    return window.triggers;
  }

  private flushGroup(groupId: string, final = false) {
    const triggers = this.takeWindow(groupId);
    if (!triggers) return;
    if (this.full(groupId) && !this.waiting.has(groupId)) {
      this.overloaded(groupId, triggers.length);
      return;
    }
    const now = Date.now();
    for (const item of triggers) this.queuedAt.set(item.message, now);
    return this.enqueue('batch', triggers, final);
  }

  private collect(last: Message, limit: number, eligible: (m: Message) => boolean) {
    const window = this.windows.get(last.groupId);
    if (!window || !limit) return [];
    const extra: Pending[] = [];
    window.triggers = window.triggers.filter(item => {
      if (extra.length >= limit || item.previous || !eligible(item.message) || item.message.userId !== last.userId ||
          this.history.position(item.message) <= this.history.position(last)) return true;
      extra.push(item);
      return false;
    });
    if (!window.triggers.length) this.takeWindow(last.groupId);
    return extra;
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
        const item = work.items.find(
          ({ message, previous }) => previous && this.history.position(message) > work.checkedThrough,
        );
        if (!item?.previous) break;
        work.checkedThrough = this.history.position(item.message);
        const groupId = item.message.groupId;
        if (this.stale(item.message) || mentionsOnly(this.config,groupId) || this.ports.gateOnly?.(groupId) !== undefined) continue;
        const previous=item.previous;
        const match = await this.repeater.match(item, signal);
        if (!match || item.previous!==previous || !work.items.includes(item)) continue;
        signal.throwIfAborted();
        if (!this.repeater.cover(match.sources)) continue;
        for (const m of match.sources) this.repeated.add(m);
        if (match.send && !mentionsOnly(this.config,groupId) && this.ports.gateOnly?.(groupId) === undefined) {
          const {reply,previousImages}=match.send;
          try {
            await this.ports.output.send(reply, signal,()=>{
              if (mentionsOnly(this.config,groupId)) throw new BridgeError('QQ_DENIED','Mention-only window.');
            });
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof BridgeError && (error.code==='QQ_DENIED' || error.code==='CANCELLED')) throw error;
            // No retry after an uncertain delivery. Only the matched run
            // is consumed, so the rest of this batch can still reach the gate.
            this.ports.onRepeatFailure?.(groupId);
            continue;
          }
          if (!signal.aborted) this.repeater.delivered(groupId,match.send);
          work.repeated = true;
          const image=reply.segments.find(s=>s.type==='image');
          if (image) this.ports.stickers?.repeated?.(groupId,item.message.id,image.data,previousImages);
        }
      }
      for (const {message} of work.items) {
        if (this.repeater.covered(message)) this.repeated.add(message);
      }
      // If one speaker repeated the text before another joined, the earlier
      // copies belong to the same run. Never infer image equality from a caption.
      for (let i = work.items.length - 1; i > 0; i--) {
        const { message, previous } = work.items[i]!;
        if (previous && !message.attachments.length && this.repeated.has(message))
          this.repeated.add(previous);
      }
    } finally {
      work.preparing = false;
    }
  }

  private async dispatch(
    kind: 'direct' | 'batch',
    groupId: string,
    work: WaitingBatch,
    signal: AbortSignal,
    final: boolean,
    recovered = false,
  ): Promise<Outcome> {
    // An adjacent match may finish while the first image is being analyzed.
    const triggers: Message[] = [];
    let expired = 0;
    const restricted=mentionsOnly(this.config,groupId);
    for (const { message } of work.items) {
      if (this.stale(message)) expired++;
      else if ((!restricted || message.mentionedBot) && !this.repeated.has(message)) {
        triggers.push(message);
        continue;
      }
      this.drawingAccess.delete(message);
    }
    if (expired) this.ports.onSkip?.(groupId, 'STALE_BATCH', expired);
    if (!triggers.length) return work.repeated ? 'replied' : 'skipped';
    const last = triggers.at(-1)!;

    const recent = this.history.recent(last, triggers, this.config.recentMessages);
    // Weak keys keep references available for a second gate pass.
    const access = new Map<Message, DrawAccess>();
    for (const m of triggers) {
      const draw = this.drawingAccess.get(m);
      if (draw) access.set(m, draw);
    }
    // Keep this logical turn when the gate asks for a supplement.
    const turnId=currentTurnId();
    if (turnId) for (const message of triggers) this.turns.set(message,turnId);
    const canDefer = !final && this.ports.gateOnly?.(groupId) === undefined && this.supplements.canWait(triggers);
    // Only a cancelled, read-only inference may be reconsidered. Never
    // replay a lookup, tool, outbound review, acknowledgement or delivery.
    let reading=false;
    if (!recovered && channelFor(groupId).resolveQuotes) this.reconsider.set(groupId,(ids,mayContain)=>{
      if (!reading || !signal.aborted || !triggers.some(m=>mayContain(m.id)) ||
          triggers.some(m=>ids.has(m.id) || (m.replyToId && ids.has(m.replyToId)) ||
            (m.quoteSourceId && ids.has(m.quoteSourceId)) ||
            this.history.messages.get(groupId,m.id)!==m)) return;
      this.reconsider.delete(groupId);
      if (this.full(groupId)) return void this.overloaded(groupId,triggers.length);
      this.scheduler.enqueue(kind,groupId,triggers.map(m=>m.id),
        next=>this.dispatch(kind,groupId,work,next,true,true),undefined,turnId);
    });
    try {
      return await withOrigin(messageOrigin(triggers,kind),async()=>{
        const outcome = await this.route({
          context: { kind, triggers, recent, canDefer }, access, repeated: (m) => this.repeated.has(m),
          inference:active=>{reading=active;},
          waitForMore: canDefer ? () => this.supplements.defer(kind, triggers, this.collect.bind(this)) : undefined,
        },signal);
        if (!signal.aborted) for (const m of triggers) this.images.describeLater(m);
        return outcome;
      });
    } finally { this.reconsider.delete(groupId); }
  }

  private enqueue(kind: 'direct' | 'batch', batch: Pending[], final = false, independent = false) {
    const groupId = batch[0]!.message.groupId;
    const waiting = !independent && kind === 'batch' ? this.waiting.get(groupId) : undefined;
    const work = waiting ?? { id: '', items: batch, repeated: false, preparing: false, checkedThrough: 0 };
    const prepare =
      !work.preparing && batch.some((item) => item.previous)
        ? (signal: AbortSignal) => this.checkRepeats(work, signal)
        : undefined;
    if (prepare) work.preparing = true;
    if (waiting) {
      // Keep the existing queue position. Overflow stays in history but cannot
      // become an unbounded list of trigger IDs in the next model request.
      const joined = waiting.items.concat(batch);
      work.items = joined.slice(-this.config.maxBatch);
      if (joined.length > work.items.length)
        this.ports.onSkip?.(groupId, 'BATCH_LIMIT', joined.length - work.items.length);
      this.scheduler.updateBatch(
        work.id,
        work.items.map((item) => item.message.id),
        prepare,
      );
      return work.id;
    }
    const route = (signal: AbortSignal) => this.dispatch(kind, groupId, work, signal, final);
    work.id = this.scheduler.enqueue(
      kind,
      groupId,
      batch.map((item) => item.message.id),
      async (signal) => {
        const messages = work.items
          .map((item) => item.message)
          .filter((m) => !this.repeated.has(m) && !this.stale(m));
        // When a question has text the gate can request the original directly.
        // A picture-only turn needs a caption first. Resume it after vision,
        // allowing later chat and commands through while the image is processed.
        const earlyGate =
          this.ports.inspect &&
          permitted(this.config.tools,groupId,'inspect_image',toolModel(this.ports.models)) && (this.ports.detailReady?.() ?? this.ports.models.roleReady('detail')) &&
          this.ports.gateOnly?.(groupId) === undefined &&
          !messages.some(m=>m.attachments.some(a=>mediaType(a.kind)==='voice')) &&
          messages.some(m=>!m.sticker && hasUserText(m));
        if (!earlyGate) {
          const needed = await this.images.prerequisites(messages, signal);
          signal.throwIfAborted();
          if (needed.size) {
            const ids = messages.map((m) => m.id);
            const accepted=withOrigin(messageOrigin(messages,kind),()=>this.images.scheduleTurn(groupId,ids,needed,()=>{
              if (this.full(groupId)) this.overloaded(groupId, ids.length);
              else this.scheduler.enqueue(kind, groupId, ids, route,undefined,currentTurnId());
            }));
            if (!accepted) {
              this.overloaded(groupId, messages.length);
              return 'skipped';
            }
            return 'observed';
          }
        }
        return route(signal);
      },
      prepare,
      this.turns.get(batch[0]!.message),
    );
    if (!independent && kind === 'batch') this.waiting.set(groupId, work);
    return work.id;
  }
}
