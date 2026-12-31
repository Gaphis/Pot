import { lstatSync,readFileSync } from 'node:fs';
import { z } from 'zod';
import { JsonWriter } from '../harness/json-writer.js';
import { safeFailureCode } from '../shared/model-diagnostics.js';
import type { Task } from '../harness/scheduler.js';
import type { UsageEvent } from '../harness/models.js';

const lifetime=7*86400000;
const limit=500;
const entry=z.strictObject({
  turnId:z.uuidv4(),
  time:z.int().nonnegative(),
  state:z.enum(['running','completed','cancelled','failed','interrupted']),
  outcome:z.enum(['skipped','observed','replied','proposed','deferred']).optional(),
  gate:z.enum(['passed','declined','closed','threshold','observed','skipped']).optional(),
  score:z.number().min(0).max(10).optional(),
  threshold:z.number().min(0).max(10).optional(),
  delivery:z.enum(['receipt','result','repeat']).optional(),
  failure:z.string().refine(code=>!!safeFailureCode(code)).optional(),
  silent:z.boolean().optional(),
  timer:z.enum(['sent','unchanged','cancelled','retrying','failed','unconfirmed']).optional(),
  calls:z.int().min(0),
  tokens:z.int().min(0),
});
type Row=z.infer<typeof entry>;

// No message IDs, group identifiers, prompts, model names or free-form
// errors. Only a trace already visible to the local operator can be joined.
export class TurnIndex {
  private rows=new Map<string,Row>();
  private writer?:JsonWriter;
  private timer?:NodeJS.Timeout;
  warning='';
  constructor(file:string,private readonly changed:()=>void) {
    try {
      const stat=lstatSync(file,{throwIfNoEntry:false});
      if (stat) {
        if (!stat.isFile() || stat.size>512*1024) throw Error();
        const saved=z.array(entry).max(limit).parse(JSON.parse(readFileSync(file,'utf8')));
        for (const item of saved) {
          if (item.state==='running') item.state='interrupted';
          this.rows.set(item.turnId,item);
        }
      }
      this.writer=new JsonWriter(file,()=>this.snapshot(),failed=>{
        this.warning=failed?'轮次诊断暂时无法写入。':'';
        changed();
      });
      this.prune();
      if (stat) this.writer.changed();
      this.timer=setInterval(()=>{
        const size=this.rows.size;
        this.prune();
        if (size!==this.rows.size) {this.writer?.changed();changed();}
      },3600000).unref();
    } catch {this.warning='轮次诊断文件异常，当前记录仅保留在内存。';}
  }

  private prune() {
    const cutoff=Date.now()-lifetime;
    for (const [key,row] of this.rows) if (row.time<cutoff) this.rows.delete(key);
    if (this.rows.size>limit) this.rows.delete(this.rows.keys().next().value!);
  }

  private update(id:string|undefined,patch:Partial<Row>) {
    if (!id || !z.uuidv4().safeParse(id).success) return;
    const old=this.rows.get(id);
    const row=entry.safeParse({turnId:id,state:'running',calls:0,tokens:0,...old,...patch,time:Date.now()});
    if (!row.success) return;
    this.rows.delete(id);
    this.rows.set(id,row.data);
    this.prune();
    this.writer?.changed();
  }

  task(task:Task) {
    if (task.state==='queued' || task.kind==='memory') return;
    this.update(task.turnId,{state:task.state,outcome:task.outcome,failure:safeFailureCode(task.error)});
  }

  usage(event:UsageEvent) {
    if (!event.turnId) return;
    const old=this.rows.get(event.turnId);
    const usage=event.usage;
    const count=usage?.totalTokens??((usage?.input??0)+(usage?.output??0)+(usage?.cacheRead??0)+(usage?.cacheWrite??0));
    this.update(event.turnId,{calls:(old?.calls??0)+1,tokens:(old?.tokens??0)+count});
  }

  decision(id:string|undefined,data:{reply:boolean;score?:number;threshold?:number;sample?:{blocked?:'declined'|'closed'}},observing:boolean) {
    const gate=observing?'observed':data.reply?'passed':data.sample?.blocked??
      (data.score!==undefined && data.threshold!==undefined && data.score<data.threshold?'threshold':'skipped');
    this.update(id,{gate,score:data.score,threshold:data.threshold});
  }

  scheduled(id:string,status:string,unconfirmed:boolean) {
    const timer:Row['timer']=unconfirmed?'unconfirmed':status==='sent' || status==='unchanged' ||
      status==='cancelled' || status==='retrying' ? status : 'failed';
    const state=timer==='sent' || timer==='unchanged' ? 'completed' : timer==='cancelled'?'cancelled':'failed';
    this.update(id,{state,timer,failure:safeFailureCode(status),
      outcome:timer==='sent'?'replied':timer==='unchanged'?'observed':undefined,
      ...(timer==='sent' && {delivery:'result'})});
  }

  delivery(id:string|undefined,delivery:Row['delivery']) {this.update(id,{delivery});}
  silent(id:string|undefined) {this.update(id,{silent:true});}
  snapshot() {
    this.prune();
    return Array.from(this.rows.values());
  }
  flush() {return this.writer?.flush();}
  async close() {clearInterval(this.timer);await this.flush();}
}
