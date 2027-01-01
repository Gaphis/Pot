import { currentOrigin,currentTurnId,inTurn,newTurnId,originFor,type RequestOrigin } from './turn.js';
import { BridgeError } from '../shared/errors.js';
import { GateOutputError, type GateIssue } from '../shared/model-diagnostics.js';
import { maxParallelRequests,workerCeiling } from '../shared/model-contract.js';
import type { Trigger } from './contracts.js';

export type Outcome = 'skipped' | 'observed' | 'replied' | 'proposed' | 'deferred';
export interface Task {
  turnId: string;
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
  origin:RequestOrigin;
  task: Task;
  run: Run;
  controller: AbortController;
  complete: (task: Task) => void;
  resource?: symbol;
  external?:boolean;
  memoryCheckAtCall?:boolean;
  captured?: boolean;
  prepared?: Promise<void>;
  failed?: { error: unknown };
}

export class Scheduler {
  private sequence = 0;
  private readonly queues: Record<Trigger, Entry[]> = { command: [], direct: [], batch: [], memory: [] };
  private readonly active = new Map<string|symbol, Entry>();
  private readonly preparations = new Map<string, Promise<void>>();
  private readonly waiting = new Set<() => void>();
  private scheduled = false;
  private memoryDeadline?: () => number;
  private wake?: NodeJS.Timeout;

  holdMemoryUntil(deadline: () => number) {
    this.memoryDeadline = deadline;
    this.recheckMemory();
  }

  recheckMemory() {
    if (this.queues.memory.length) this.kick();
  }

  constructor(private readonly notify:(task:Task)=>void=()=>{},
      private parallel=maxParallelRequests,private external=0) {
    this.validate(parallel,external);
  }

  private validate(parallel:number,external:number) {
    if (!Number.isInteger(parallel) || parallel<1 || parallel>(external ? workerCeiling : maxParallelRequests) ||
        !Number.isInteger(external) || external<0 || external>workerCeiling)
      throw new RangeError('Invalid conversation concurrency.');
  }

  configure(parallel:number,external=0) {
    this.validate(parallel,external);
    this.parallel=parallel;
    this.external=external;
    this.kick();
  }

  occupancy(external=false) {
    const include=(e:Entry)=>!e.resource && !!e.external===external;
    const running=[...this.active.values()].filter(include).length;
    const waiting=Object.values(this.queues).reduce((n,q)=>n+q.filter(include).length,0);
    return {running,waiting,limit:external ? this.external : this.parallel};
  }

  // Project direct admissions, including unconfirmed receipts. A free
  // worker cannot start a second job from an already occupied room.
  canAdmit(group:string,external:boolean,limit:number,reserved:readonly {groupId:string;external?:boolean}[]) {
    let slots=(external?this.external:this.parallel)-this.occupancy(external).running;
    const blocked=new Set(this.active.keys());
    let waiting=0;
    const consider=(id:string,other=false)=>{
      const ready=!blocked.has(id) && slots>0;
      blocked.add(id);
      if (other!==external) return;
      if (ready) slots--;
      else waiting++;
    };
    for (const entry of [...this.queues.command,...this.queues.direct]) {
      if (!entry.resource) consider(entry.task.groupId,entry.external);
    }
    for (const job of reserved) consider(job.groupId,job.external);
    return (!blocked.has(group) && slots>0) || waiting<limit;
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

  enqueue(kind: Trigger, groupId: string, sourceIds: string[], run: Run, prepare?: Prepare, turnId?: string) {
    return this.schedule(kind, groupId, sourceIds, run, {prepare,turnId}).id;
  }

  // done always resolves with a terminal state, including cancellation before start.
  schedule(kind: Trigger, groupId: string, sourceIds: string[], run: Run,
      {prepare,resource,captured,external,turnId=newTurnId(),memoryCheckAtCall,origin}: {turnId?:string;memoryCheckAtCall?:boolean;prepare?:Prepare; resource?:symbol; captured?:boolean;external?:boolean;origin?:RequestOrigin} = {}) {
    if (external && (!this.external || resource)) throw new RangeError('Invalid external queue.');
    const task: Task = { turnId, id: String(++this.sequence), kind, groupId, sourceIds, state: 'queued' };
    let complete!: (task: Task) => void;
    const done = new Promise<Task>(resolve => { complete = resolve; });
    const inherited=turnId===currentTurnId()?currentOrigin():undefined;
    const entry: Entry = { task, run, controller: new AbortController(), complete, resource, captured, external, memoryCheckAtCall,
      origin:origin??inherited??originFor(groupId,kind) };
    this.queues[kind].push(entry);
    if (prepare) this.prepare(entry, prepare);
    inTurn(turnId, () => this.notify(task));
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
      return inTurn(entry.task.turnId, () => run(controller.signal),entry.origin);
    }).catch(error => { entry.failed = {error}; }).finally(() => {
      if (entry.prepared===done) entry.prepared=undefined;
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
      clearTimeout(this.wake);
      this.wake = undefined;
      // Preserve priority and FIFO among eligible tasks, without blocking
      // another group behind a busy group at the front of the queue.
      const blocked = new Set(this.active.keys());
      // A dedicated serial resource (drawing admission or speech) has its own slot.
      // It must never consume the last interactive conversation slot.
      const used=[0,0];
      for (const entry of this.active.values()) if (!entry.resource) {
        const slot=entry.external?1:0;
        used[slot]=used[slot]!+1;
      }
      for (const queue of Object.values(this.queues)) {
        const wait=queue===this.queues.memory && queue.length && this.memoryDeadline
          ? this.memoryDeadline()-Date.now() : 0;
        for (let i = 0; i < queue.length;) {
          const entry = queue[i]!;
          // Local bookkeeping can still enter its room. It must recheck
          // admission if the pending data changes before it starts.
          if (wait>0 && !entry.memoryCheckAtCall) {
            this.wake ??= setTimeout(()=>this.kick(),wait).unref();
            i++;
            continue;
          }
          const key = entry.resource ?? entry.task.groupId;
          // Pool capacity and same-conversation exclusion are different
          // constraints. Never replace a group key with a worker ID.
          const slot=entry.external?1:0;
          // Keep a batch editable until its comparison finishes. A recall
          // can remove one source without cancelling the survivors.
          if (entry.prepared || blocked.has(key) || (!entry.resource && used[slot]! >= (entry.external?this.external:this.parallel))) {
            blocked.add(key);
            i++;
            continue;
          }
          queue.splice(i, 1);
          blocked.add(key);
          if (!entry.resource) used[slot]=used[slot]!+1;
          this.active.set(key, entry);
          void inTurn(entry.task.turnId, () => this.execute(entry),entry.origin);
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
    inTurn(terminal.turnId, () => this.notify(terminal));
    this.kick();
  }

  private async execute(entry: Entry) {
    const {task, controller, run} = entry;
    this.notify({...task, state:'running'});
    let terminal: Task;
    try {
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
