import { BridgeError } from '../bridge/protocol.js';
import type { Trigger } from './contracts.js';

export type Outcome = 'skipped' | 'observed' | 'replied' | 'proposed';
export interface Task {
  id: string;
  kind: Trigger;
  groupId: string;
  sourceIds: string[];
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  outcome?: Outcome;
  error?: string;
}
type Run = (signal: AbortSignal) => Promise<Outcome>;
interface Entry { task: Task; run: Run; controller: AbortController }

export class Scheduler {
  private sequence = 0;
  private queues: Record<Trigger, Entry[]> = { command: [], direct: [], batch: [], memory: [] };
  private active?: Entry;
  private draining?: Promise<void>;
  private readonly notify: (task: Task) => void;

  constructor(notify: (task: Task) => void = () => {}) {
    this.notify = notify;
  }

  get pendingCount() {
    return this.queues.command.length + this.queues.direct.length + this.queues.batch.length + this.queues.memory.length;
  }

  get busy() { return !!this.active || this.pendingCount > 0; }

  cancelAll(matches: (groupId: string) => boolean = () => true) {
    if (this.active && matches(this.active.task.groupId)) this.active.controller.abort();
    for (const queue of Object.values(this.queues)) {
      for (const { task } of [...queue]) if (matches(task.groupId)) this.cancel(task.id);
    }
  }

  enqueue(kind: Trigger, groupId: string, sourceIds: string[], run: Run) {
    const task: Task = { id: String(++this.sequence), kind, groupId, sourceIds, state: 'queued' };
    this.queues[kind].push({ task, run, controller: new AbortController() });
    this.draining ??= Promise.resolve().then(() => this.drain());
    this.notify(task);
    return task.id;
  }

  cancel(id: string) {
    if (this.active?.task.id === id) {
      this.active.controller.abort();
      return true;
    }
    for (const queue of Object.values(this.queues)) {
      const index = queue.findIndex(entry => entry.task.id === id);
      if (index === -1) continue;
      const [entry] = queue.splice(index, 1);
      this.notify({ ...entry!.task, state: 'cancelled' });
      return true;
    }
    return false;
  }

  async idle() {
    while (this.draining) await this.draining;
  }

  private async drain() {
    const { command, direct, batch, memory } = this.queues;
    while ((this.active = command.shift() ?? direct.shift() ?? batch.shift() ?? memory.shift())) {
      const { task, controller, run } = this.active;
      this.notify({ ...task, state: 'running' });
      let terminal: Task;
      try {
        const outcome = await run(controller.signal);
        controller.signal.throwIfAborted();
        terminal = { ...task, state: 'completed', outcome };
      } catch (err) {
        terminal = controller.signal.aborted
          ? { ...task, state: 'cancelled' }
          : { ...task, state: 'failed', error: err instanceof BridgeError ? err.code : 'TASK_FAILED' };
      }
      this.active = undefined;
      this.notify(terminal);
    }
    this.draining = undefined;
  }
}
