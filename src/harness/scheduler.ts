import { BridgeError } from '../shared/errors.js';
import { GateOutputError, type GateIssue } from '../shared/model-diagnostics.js';
import { maxParallelRequests } from '../shared/model-contract.js';
import type { Trigger } from './contracts.js';

export type Outcome = 'skipped' | 'observed' | 'replied' | 'proposed' | 'deferred';
export interface Task {
  id: string;
  kind: Trigger;
  groupId: string;
  sourceIds: string[];
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  outcome?: Outcome;
  error?: string;
  gateFailure?: {issue: GateIssue; retries: number};
}
type Run = (signal: AbortSignal) => Promise<Outcome>;
type Prepare = (signal: AbortSignal) => Promise<void>;
interface Entry {
  task: Task;
  run: Run;
  controller: AbortController;
  complete: (task: Task) => void;
  resource?: symbol;
  captured?: boolean;
  prepared?: Promise<void>;
  failed?: { error: unknown };
}

export class Scheduler {
  private sequence = 0;
  private readonly queues: Record<Trigger, Entry[]> = { command: [], direct: [], batch: [], memory: [] };
  private readonly active = new Map<string|symbol, Entry>();
  private readonly preparations = new Map<string, Promise<void>>();
  private scheduled = false;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly notify: (task: Task) => void = () => {},
      private readonly parallel = maxParallelRequests) {
    if (!Number.isInteger(parallel) || parallel < 1 || parallel > maxParallelRequests) {
      throw new RangeError('Invalid conversation concurrency.');
    }
  }

  get pendingCount() {
    return this.queues.command.length + this.queues.direct.length + this.queues.batch.length + this.queues.memory.length;
  }

  pendingIn(group:string) {
    let count=0;
    for (const queue of Object.values(this.queues)) for (const entry of queue)
      if (entry.task.groupId===group) count++;
    return count;
  }

  get busy() { return !!(this.active.size || this.pendingCount || this.preparations.size); }

  cancelAll(matches: (groupId: string) => boolean = () => true) {
    for (const entry of this.active.values()) if (matches(entry.task.groupId)) entry.controller.abort();
    for (const queue of Object.values(this.queues)) {
      for (const { task } of [...queue]) if (matches(task.groupId)) this.cancel(task.id);
    }
  }

  enqueue(kind: Trigger, groupId: string, sourceIds: string[], run: Run, prepare?: Prepare) {
    return this.schedule(kind, groupId, sourceIds, run, {prepare}).id;
  }

  // done always resolves with a terminal state, including cancellation before start.
  schedule(kind: Trigger, groupId: string, sourceIds: string[], run: Run,
      {prepare,resource,captured}: {prepare?:Prepare; resource?:symbol; captured?:boolean} = {}) {
    const task: Task = { id: String(++this.sequence), kind, groupId, sourceIds, state: 'queued' };
    let complete!: (task: Task) => void;
    const done = new Promise<Task>(resolve => { complete = resolve; });
    const entry: Entry = { task, run, controller: new AbortController(), complete, resource, captured };
    this.queues[kind].push(entry);
    if (prepare) this.prepare(entry, prepare);
    this.notify(task);
    this.kick();
    return {id: task.id, done};
  }

  updateBatch(id: string, sourceIds: string[], prepare?: Prepare) {
    const entry = this.queues.batch.find(e => e.task.id === id);
    if (!entry) return false;
    entry.task = {...entry.task, sourceIds};
    if (prepare) this.prepare(entry, prepare);
    return true;
  }

  // Static repeats can run ahead of busy models. Keep them ordered within
  // each conversation and share cancellation with the pending batch.
  private prepare(entry: Entry, run: Prepare) {
    const {controller, task: {groupId}} = entry;
    const previous = this.preparations.get(groupId) ?? Promise.resolve();
    const done = previous.then(() => {
      controller.signal.throwIfAborted();
      return run(controller.signal);
    }).catch(error => { entry.failed = {error}; }).finally(() => {
      if (this.preparations.get(groupId) === done) this.preparations.delete(groupId);
      this.kick();
    });
    entry.prepared = done;
    this.preparations.set(groupId, done);
  }

  cancelSource(group:string,id:string,mayContain?:(trigger:string)=>boolean,prepared=false) {
    const matches=(task:Task,captured:boolean)=>task.groupId===group &&
      (task.sourceIds.includes(id) || (captured && task.kind!=='command' && mayContain && task.sourceIds.some(mayContain)));
    for (const entry of this.active.values()) if (matches(entry.task,true)) entry.controller.abort();
    for (const queue of Object.values(this.queues))
      for (const {task,captured} of [...queue]) if (matches(task,prepared || !!captured)) this.cancel(task.id);
  }

  cancel(id: string) {
    for (const entry of this.active.values()) {
      if (entry.task.id !== id) continue;
      entry.controller.abort();
      return true;
    }
    for (const queue of Object.values(this.queues)) {
      const index = queue.findIndex(entry => entry.task.id === id);
      if (index === -1) continue;
      const entry = queue.splice(index, 1)[0]!;
      entry.controller.abort();
      this.finish(entry, {...entry.task, state: 'cancelled'});
      return true;
    }
    return false;
  }

  async idle() {
    while (this.busy) await new Promise<void>(resolve => this.waiting.add(resolve));
  }

  private kick() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      // Preserve priority and FIFO among eligible tasks, without blocking
      // another group behind a busy group at the front of the queue.
      const blocked = new Set(this.active.keys());
      // A dedicated serial resource (drawing admission or speech) has its own slot.
      // It must never consume the last interactive conversation slot.
      let groups=[...this.active.values()].filter(entry=>!entry.resource).length;
      for (const queue of Object.values(this.queues)) {
        for (let i = 0; i < queue.length;) {
          const entry = queue[i]!;
          const key = entry.resource ?? entry.task.groupId;
          if (blocked.has(key) || (!entry.resource && groups>=this.parallel)) {
            i++;
            continue;
          }
          queue.splice(i, 1);
          blocked.add(key);
          if (!entry.resource)groups++;
          this.active.set(key, entry);
          void this.execute(entry);
        }
      }
      if (!this.busy) {
        for (const resolve of this.waiting) resolve();
        this.waiting.clear();
      }
    });
  }

  private finish(entry: Entry, terminal: Task) {
    entry.complete(terminal);
    this.notify(terminal);
    this.kick();
  }

  private async execute(entry: Entry) {
    const {task, controller, run} = entry;
    this.notify({...task, state:'running'});
    let terminal: Task;
    try {
      if (entry.prepared) await entry.prepared;
      controller.signal.throwIfAborted();
      if (entry.failed) throw entry.failed.error;
      const outcome = await run(controller.signal);
      // Cancellation cannot undo a delivery the adapter already confirmed.
      if (outcome !== 'replied') controller.signal.throwIfAborted();
      terminal = {...task,state:'completed',outcome};
    } catch (err) {
      terminal = controller.signal.aborted
        ? {...task,state:'cancelled'}
        : {...task, state:'failed', error:err instanceof BridgeError ? err.code : 'TASK_FAILED',
          ...(err instanceof GateOutputError && {gateFailure:{issue:err.issue,retries:err.retries}})};
    }
    this.active.delete(entry.resource ?? task.groupId);
    this.finish(entry, terminal);
  }
}
