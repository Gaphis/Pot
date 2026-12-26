import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { isGroup } from '../../shared/channel.js';
import { maxWaiting, type HarnessPorts } from '../ports.js';
import type { Scheduler } from '../scheduler.js';
import { permitted, type ToolPolicy } from '../tools.js';

// Background synthesis is independent of personal profiles and their mention quota.
export class GroupMemory {
  private readonly jobs = new Map<string, {id: string; pending: boolean}>();

  constructor(
    private readonly policy:ToolPolicy,
    private readonly ports:Pick<HarnessPorts,'models'|'archive'|'gateOnly'|'canReply'>,
    private readonly queue:Scheduler,
  ) {}

  private allowed(group:string) {
    return isGroup(group) && this.ports.gateOnly?.(group) === undefined &&
      (this.ports.canReply?.(group) ?? true) &&
      permitted(this.policy,group,'recall_memory',this.ports.models.mainModelKey);
  }

  read(group:string) {
    if (this.allowed(group)) return this.ports.archive?.groupProfile(group);
  }

  withdraw(group:string) {
    const job=this.jobs.get(group);
    if (job) this.queue.cancel(job.id);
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
    if (!ready() || !archive.prepareGroup(group)) return;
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
