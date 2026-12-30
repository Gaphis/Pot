import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { isGroup } from '../../shared/channel.js';
import { maxWaiting, type HarnessPorts } from '../ports.js';
import type { Scheduler } from '../scheduler.js';
import { toolModel, permitted, type ToolPolicy } from '../tools.js';

const minimumBatch=12;
const maximumWaitMs=2*60*60*1000;

// Background synthesis is independent of personal profiles and their mention quota.
export class GroupMemory {
  private readonly timers = new Map<string,NodeJS.Timeout>();
  private readonly jobs = new Map<string, {id: string; pending: boolean}>();

  constructor(
    private readonly policy:ToolPolicy,
    private readonly ports:Pick<HarnessPorts,'models'|'archive'|'gateOnly'|'canReply'>,
    private readonly queue:Scheduler,
  ) {}

  private allowed(group:string) {
    return isGroup(group) && this.ports.gateOnly?.(group) === undefined &&
      (this.ports.canReply?.(group) ?? true) &&
      permitted(this.policy,group,'recall_memory',toolModel(this.ports.models));
  }

  get busy() { return this.jobs.size>0; }

  read(group:string) {
    if (this.allowed(group)) return this.ports.archive?.groupProfile(group);
  }

  withdraw(group:string) {
    const job=this.jobs.get(group);
    if (job) this.queue.cancel(job.id);
  }

  cancel(matches:(group:string)=>boolean) {
    for (const [group,job] of this.jobs) if (matches(group)) job.pending=false;
    for (const [group,timer] of this.timers) if (matches(group)) {
      clearTimeout(timer);
      this.timers.delete(group);
    }
  }

  update(group:string) {
    const {archive,models}=this.ports;
    if (!archive || !this.allowed(group) || this.queue.pendingCount>=maxWaiting) return;
    const running=this.jobs.get(group);
    if (running) {
      running.pending=true;
      return;
    }
    const ready = () => this.allowed(group) && models.ready && models.roleReady('memory');
    // No synthetic task for an empty or single-speaker tail. The CLI
    // observes task completions, and a scheduled read must recheck evidence
    // after any wait behind other jobs in this room.
    if (!ready() && (models.memoryRetryAt ?? 0)<=Date.now()) return;
    const batch=archive.prepareGroup(group);
    if (!batch) return;
    // Small multi-speaker exchanges often contain no common conclusion.
    // Keep the archive cursor in place until more evidence or a fixed age.
    clearTimeout(this.timers.get(group));
    this.timers.delete(group);
    if (batch!=='continue' && !batch.more && batch.samples.length<minimumBatch) {
      const now=Date.now();
      const oldest=Math.min(now,...batch.samples.map(s=>s.at));
      const wait=oldest+maximumWaitMs-now;
      if (wait>0) {
        this.timers.set(group,setTimeout(()=>{
          this.timers.delete(group);
          this.update(group);
        },wait).unref());
        return;
      }
    }
    const {id,done}=this.queue.schedule('memory',group,[],async signal=>{
      const check=()=>{
        signal.throwIfAborted();
        if (!ready()) throw new BridgeError('DISABLED','Group profile disabled.');
      };
      check();
      const scope=createHash('sha256').update(group).digest('hex').slice(0,12);
      const current=archive.prepareGroup(group);
      if (!current) return 'skipped';
      if (current==='continue') {
        // Yield to I/O and queue the next bounded scan behind interactive work.
        await yieldTurn(undefined,{signal});
        job.pending=true;
        return 'skipped';
      }
      const items=await models.refreshGroup(scope,current.content,signal,check);
      check();
      if (archive.commitGroup(group,current,items) && current.more) job.pending=true;
      return 'observed';
    });
    const job={id,pending:false};
    this.jobs.set(group,job);
    void done.then(task=>{
      this.jobs.delete(group);
      if (job.pending && task.state==='completed') this.update(group);
    });
  }
}
