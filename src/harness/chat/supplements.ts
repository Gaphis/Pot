import type { Config, Message } from '../contracts.js';
import type { Pending } from '../repeat.js';

type Kind = 'batch' | 'direct';
interface Window {
  kind: Kind;
  items: Pending[];
  timer: NodeJS.Timeout;
  deadline: number;
}

const key = (m: Message) => JSON.stringify([m.groupId, m.userId]);

// Deadlines use local arrival time. Neither a delayed gateway timestamp nor
// another trip through the gate can extend the original collection budget.
export class Supplements {
  private readonly windows = new Map<string, Window>();
  private readonly until = new WeakMap<Message, number>();
  private readonly received = new WeakMap<Message, number>();

  constructor(
    private readonly config: Pick<Config, 'directWindowMs' | 'maxDirectWaitMs' | 'maxBatch'>,
    private readonly submit: (kind: Kind, items: Pending[], final: boolean) => void,
  ) {}

  get size() { return this.windows.size; }

  pendingIn(group:string) {
    let count=0;
    for (const window of this.windows.values()) if (window.items[0]?.message.groupId===group) count++;
    return count;
  }

  private take(id: string) {
    const window = this.windows.get(id);
    if (window) {
      clearTimeout(window.timer);
      this.windows.delete(id);
    }
    return window;
  }

  flush(id?: string, force = true) {
    if (id === undefined) {
      for (const k of this.windows.keys()) this.flush(k);
      return;
    }
    const window = this.take(id);
    if (window) this.submit(window.kind, window.items, force || Date.now() >= window.deadline);
  }

  cancel(matches: (group: string) => boolean) {
    for (const [id, window] of this.windows)
      if (matches(window.items[0]!.message.groupId)) this.take(id);
  }

  withdraw(group: string, messageId: string) {
    for (const [id, window] of this.windows) {
      if (window.items[0]!.message.groupId !== group) continue;
      window.items = window.items.filter(p => p.message.id !== messageId);
      if (!window.items.length) this.take(id);
      else if (!window.items.some(p => p.message.mentionedBot || p.message.explicit))
        window.kind = 'batch';
    }
  }

  private arm(id: string, kind: Kind, items: Pending[], deadline: number) {
    for (const {message} of items) this.until.set(message, deadline);
    const ms = Math.min(this.config.directWindowMs, deadline - Date.now());
    if (ms <= 0 || items.length >= this.config.maxBatch) {
      this.submit(kind, items, true);
      return;
    }
    const timer = setTimeout(() => this.flush(id, false), ms);
    this.windows.set(id, {kind, items, deadline, timer});
  }

  has(message: Message) { return this.windows.has(key(message)); }

  accept(message: Message, direct: boolean) {
    if (!this.config.directWindowMs) return false;
    const now = Date.now();
    this.received.set(message, now);
    const id = key(message);
    if ((this.windows.get(id)?.deadline ?? Infinity) <= now) this.flush(id);
    const previous = this.take(id);
    const deadline = previous?.deadline ?? now + this.config.maxDirectWaitMs;
    this.until.set(message, deadline);
    if (!direct && !previous) return false;
    const items = previous?.items ?? [];
    items.push({message});
    this.arm(id, direct ? 'direct' : previous!.kind, items, deadline);
    return true;
  }

  canWait(messages: Message[]) {
    const first = messages[0]!;
    return messages.length < this.config.maxBatch && (this.until.get(first) ?? 0) > Date.now() &&
      messages.every(m => m.userId === first.userId);
  }

  defer(kind: Kind, messages: Message[], collect: (last: Message, limit: number, eligible: (m: Message) => boolean) => Pending[]) {
    const first = messages[0]!;
    const id = key(first);
    const deadline = this.until.get(first)!;
    const eligible = (m: Message) => (this.received.get(m) ?? Infinity) < deadline;
    // A second direct window or ordinary follow-ups may already be collecting
    // while the model is deciding. Move each message exactly once.
    const next = this.windows.get(id);
    const merge = next && next.items.every(p => eligible(p.message));
    const room = this.config.maxBatch - messages.length - (merge ? next.items.length : 0);
    if (room < 0) return false;
    const extra = collect(messages.at(-1)!, room, eligible);
    if (!merge && !extra.length && Date.now() >= deadline) return false;
    const items: Pending[] = messages.map(message => ({message}));
    items.push(...extra, ...(merge ? this.take(id)!.items : []));
    this.arm(id, merge ? next.kind : kind, items, deadline);
    return true;
  }
}
