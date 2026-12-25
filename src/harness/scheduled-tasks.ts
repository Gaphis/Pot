import { openDatabase } from './sqlite.js';
import {createHash,randomBytes} from 'node:crypto';
import {existsSync,mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import { BridgeError } from '../shared/errors.js';
import { maxBackgroundRequests } from '../shared/model-contract.js';
import type {Message} from './contracts.js';
import {passiveUntil} from './qq-reply.js';
import {beijing,frequency,nextRun,resolveMorning,scheduleTool,spokenTime,timing,type ScheduleFeedback,type ScheduleTool,type Timing} from './timing.js';

type Sender=Pick<Message,'groupId'|'userId'|'id'|'timestamp'> & {text?:string};
type Result=ScheduleFeedback & {id?:string};
export type TimedJob={id:string;groupId:string;kind:'reminder'|'agent';text:string;prompt?:string;due:number;
  replyTo?:string;expires?:number};
export type TimedRunner=(job:TimedJob,signal:AbortSignal,save:(text:string)=>void,beginEffect:()=>void)=>Promise<void>;
const transient = new Set(['BRIDGE_EXIT','DISABLED','BUSY','RATE_LIMITED','TIMEOUT','TOOL_POLICY_CHANGED']);
const recovering = Symbol('transport-recovery');
type Row={
  id:string;scope:string;owner:string;kind:TimedJob['kind'];body:string;prompt:string|null;rule:string;
  retry_count:number;scheduled_due:number|null;
  due:number|null;reply:string|null;expires:number|null;last:number|null;status:string;result:string|null;
};
const hash=(...items:string[])=>createHash('sha256').update(JSON.stringify(items)).digest('hex');
const unavailable='没有找到你在本会话中的这项任务。';
const activeLimit=8;
const retention=7*86400000;
const clean=(text:string)=>text.replace(/\s+/g,' ').slice(0,48);
const label=(kind:string)=>kind==='agent'?'定时任务':'提醒';

function origin(m:Sender,due:number){
  // Only the original request may receive a follow-up. Leave headroom at
  // the end of the passive reply window, and consume its sequence once.
  const expires=passiveUntil(m.groupId,m.timestamp) ?? 0;
  return due<expires ? {reply:m.id,expires} : {reply:null,expires:null};
}

export class ScheduledTasks {
  private db?:DatabaseSync;
  private timer?:NodeJS.Timeout;
  private paused=false;
  private targets=new Map<string,string>();
  private runner?:TimedRunner;
  private readonly running=new Map<string,{controller:AbortController;scope:string;kind:TimedJob['kind'];done:Promise<void>}>();
  private warning='';

  constructor(private readonly file:string,
    private readonly notify:(event?:{groupId:string;id:string;status:string})=>void=()=>{}) {}

  private open(){
    if(this.db)return this.db;
    mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
    const db=openDatabase(this.file);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS jobs(
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
          body TEXT NOT NULL, rule TEXT NOT NULL, due INTEGER, reply TEXT, expires INTEGER,
          last INTEGER, status TEXT NOT NULL, result TEXT
        );
        CREATE INDEX IF NOT EXISTS jobs_due ON jobs(due);
        CREATE INDEX IF NOT EXISTS jobs_owner ON jobs(scope,owner);
        CREATE TABLE IF NOT EXISTS receipts(event TEXT PRIMARY KEY,created INTEGER NOT NULL,job TEXT NOT NULL);`);
      const columns=db.prepare('PRAGMA table_info(jobs)').all().map(row=>row.name);
      if (!columns.includes('prompt_source')) db.exec('ALTER TABLE jobs ADD COLUMN prompt_source TEXT');
      if (!columns.includes('prompt')) db.exec('ALTER TABLE jobs ADD COLUMN prompt TEXT');
      if (!columns.includes('source')) db.exec('ALTER TABLE jobs ADD COLUMN source TEXT');
      if (!columns.includes('retry_count')) db.exec('ALTER TABLE jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      if (!columns.includes('scheduled_due')) db.exec('ALTER TABLE jobs ADD COLUMN scheduled_due INTEGER');
      this.prune(db,Date.now());
      this.db=db;
      return db;
    }catch(e){db.close();throw e;}
  }

  private prune(db:DatabaseSync,now:number){
    db.prepare('DELETE FROM jobs WHERE due IS NULL AND last<?').run(now-retention);
    db.prepare('DELETE FROM receipts WHERE created<?').run(now-retention);
  }

  private storageError(){
    this.warning='定时任务存储异常，请检查本机文件。';
    this.notify();
  }

  // Only a live adapter supplies target addresses. Models and persisted
  // instructions never choose a conversation, account or recipient.
  bind(groups:string[],runner?:TimedRunner,reconnecting=false){
    this.targets=new Map(groups.map(group=>[hash(group),group]));
    this.runner=runner;
    for(const work of this.running.values())if(!this.targets.has(work.scope))work.controller.abort(reconnecting ? recovering : undefined);
    this.arm();
  }

  withdraw(group:string,messageId:string,user:string) {
    if (!this.db && !existsSync(this.file)) return;
    const scope=hash(group),owner=hash(group,user),source=hash(scope,owner,messageId);
    try {
      const row=this.open().prepare("UPDATE jobs SET due=NULL,status='cancelled',last=?,body='',prompt=NULL,result=NULL,reply=NULL WHERE scope=? AND owner=? AND (source=? OR prompt_source=?) RETURNING id")
        .get(Date.now(),scope,owner,source,source);
      if (!row) return;
      this.running.get(String(row.id))?.controller.abort();
      this.notify();
      this.arm();
    } catch { this.storageError(); }
  }

  forget(group:string){
    const scope=hash(group);
    this.targets.delete(scope);
    for(const work of this.running.values())if(work.scope===scope)work.controller.abort();
    if(this.db || existsSync(this.file)){
      try{this.open().prepare('DELETE FROM jobs WHERE scope=?').run(scope);}
      catch{this.storageError();}
    }
    this.arm();
  }

  snapshot(){
    const rows:{group:string;id:string;kind:string;due:number|null;status:string;last:number|null}[]=[];
    if(this.db || existsSync(this.file)){
      try{
        const recent=this.open().prepare('SELECT id,scope,kind,due,last,status FROM jobs WHERE due IS NOT NULL OR last>=? ORDER BY due IS NULL,due,last DESC')
          .all(Date.now()-retention) as unknown as Row[];
        for(const row of recent){
          const group=this.targets.get(row.scope);
          if(!group)continue;
          rows.push({group,id:row.id,kind:row.kind,due:row.due,last:row.last,status:this.status(row)});
        }
      }catch{this.warning='定时任务存储异常，请检查本机文件。';}
    }
    return {rows,warning:this.warning};
  }

  private status(row:Row){
    if(row.status==='running' && !this.running.has(row.id))return 'interrupted';
    return row.status;
  }

  private summary(row:Row){
    const when=timing.parse(JSON.parse(row.rule));
    const status=this.status(row);
    const progress=status==='waiting'?'':status==='sent'?'已发送':status==='running'?'执行中':
      status==='retrying'?'等待重试':status==='interrupted'?'上次中断':row.result?'发送未确认，可查结果':'执行失败';
    return [label(row.kind),frequency(when),row.due?beijing(row.due):'',progress,clean(row.body)].filter(Boolean).join(' · ');
  }

  // The explicit /tasks command remains available for older clients.
  execute(sender:Sender,action:ScheduleTool):string {
    const result=this.invoke(sender,action);
    if(result.entries?.length)return result.entries.map(row=>'#'+row.id+' '+row.description).join('\n');
    return result.message+(result.id?' #'+result.id:'');
  }

  invoke(sender:Sender,action:ScheduleTool):Result {
    const report=(message:string,extra:Partial<Result>={}):Result=>({action:action.action,message,...extra});
    const scope=hash(sender.groupId),owner=hash(sender.groupId,sender.userId);
    if(!this.targets.has(scope) || !this.runner)return report('当前会话未开启定时任务。');
    const checked=scheduleTool.safeParse(action);
    if(!checked.success)return report('时间或任务内容无效，请重新说明。');
    const tool=checked.data;
    const now=Date.now();
    try{
      const db=this.open();
      this.prune(db,now);
      if(tool.action==='list'){
        const rows=db.prepare(`SELECT jobs.*, (SELECT MAX(created) FROM receipts WHERE job=jobs.id) AS changed
          FROM jobs WHERE scope=? AND owner=? ORDER BY due IS NULL,changed DESC,jobs.rowid DESC LIMIT 12`)
          .all(scope,owner) as unknown as (Row & {changed:number|null})[];
        const entries=rows.map(row=>({id:row.id,description:this.summary(row),changed:row.changed?beijing(row.changed):undefined}));
        return report(entries.length?entries.map(e=>e.description).join('\n'):'你在这里还没有定时任务。',{entries,purpose:tool.purpose});
      }
      const row=tool.action==='create'?undefined:db.prepare('SELECT * FROM jobs WHERE id=? AND scope=? AND owner=?')
        .get(tool.id,scope,owner) as unknown as Row|undefined;
      if(tool.action!=='create' && !row)return report(unavailable);
      if(tool.action==='result')return report(row!.result??this.summary(row!));
      const event=hash(scope,owner,sender.id);
      const receipt=db.prepare('SELECT job FROM receipts WHERE event=?').get(event);
      if(receipt)return report('这条请求已经处理过了。',{id:String(receipt.job)});
      const id=row?.id??randomBytes(5).toString('hex');
      let response:Result;
      db.exec('BEGIN IMMEDIATE');
      try{
        if(tool.action==='cancel'){
          db.prepare('DELETE FROM jobs WHERE id=? AND scope=? AND owner=?').run(id,scope,owner);
          response=report('已取消「'+clean(row!.body)+'」。',{id,committed:true});
        }else{
          if(!row){
            const usage=db.prepare('SELECT COUNT(*) AS total, COUNT(CASE WHEN owner=? THEN 1 END) AS mine FROM jobs WHERE scope=? AND due IS NOT NULL')
              .get(owner,scope)!;
            if(Number(usage.mine)>=activeLimit || Number(usage.total)>=64){
              db.exec('ROLLBACK');
              return report('定时任务已满，请先取消不再需要的任务。');
            }
          }
          if(row && (this.running.has(id) || row.due===null)){
            db.exec('ROLLBACK');
            return report('该任务正在执行或已结束，无法修改。');
          }
          const when:Timing=tool.when?resolveMorning(tool.when,sender.text??'',sender.timestamp)
            :timing.parse(JSON.parse(row!.rule));
          const due=!tool.when?row!.due!:'afterSeconds' in when
            ? Math.max(now+1000,nextRun(when,Math.min(sender.timestamp,now))!) : nextRun(when,now)!;
          const kind=tool.kind??row!.kind,body=tool.text??row!.body;
          if ((kind==='reminder' && tool.prompt) || (row && kind==='agent' && !tool.prompt &&
              (tool.text || row.kind!=='agent'))) {
            db.exec('ROLLBACK');
            return report('请补充完整的执行指令。');
          }
          // A time-only edit preserves the original instructions and their recall link.
          const prompt=kind==='agent' ? tool.prompt ?? row?.prompt ?? body : null;
          const {reply,expires}=origin(sender,due);
          if(row){
            db.prepare("UPDATE jobs SET kind=?,body=?,prompt=?,rule=?,due=?,reply=?,expires=?,status='waiting',result=NULL,last=NULL,retry_count=0,scheduled_due=NULL WHERE id=? AND scope=? AND owner=?")
              .run(kind,body,prompt,JSON.stringify(when),due,reply,expires,id,scope,owner);
          }else{
            db.prepare("INSERT INTO jobs(id,scope,owner,kind,body,prompt,rule,due,reply,expires,status) VALUES(?,?,?,?,?,?,?,?,?,?,'waiting')")
              .run(id,scope,owner,kind,body,prompt,JSON.stringify(when),due,reply,expires);
          }
          const repeat=frequency(when);
          const moment=spokenTime(due,now);
          const detail=repeat==='一次'?moment:repeat+'，下次是'+moment;
          response=report((row?'改好啦，':'记下啦，')+detail+'，'+(kind==='agent'?'我会处理':'我会提醒你')+'「'+clean(body)+'」',{id,due,repeat,committed:true});
        }
        if (tool.action!=='cancel') {
          db.prepare('UPDATE jobs SET prompt_source=CASE WHEN prompt IS NULL THEN NULL '+
            'WHEN ? THEN ? ELSE coalesce(prompt_source,source) END,source=? WHERE id=?')
            .run(Number(!!tool.prompt),event,event,id);
        }
        db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(event,now,id);
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      if(tool.action==='cancel')this.running.get(id)?.controller.abort();
      this.notify();
      this.arm();
      return response;
    }catch(error){
      if(error instanceof RangeError)return report('这个时间已经过去或无效了，请再给我一个未来的北京时间。');
      this.storageError();
      return report('暂时无法读写定时任务，请稍后再试。');
    }
  }

  private canStart(row:Row) {
    if(this.running.size>=4 || !this.targets.has(row.scope) || this.running.has(row.id))return false;
    if(row.kind==='reminder')return true;
    // Leave room for clock-only reminders while long searches are in progress.
    const agents=[...this.running.values()].filter(w=>w.kind==='agent');
    return agents.length<maxBackgroundRequests && agents.every(w=>w.scope!==row.scope);
  }

  private pending(){
    if(!this.runner || !this.targets.size || (!this.db && !existsSync(this.file)))return [];
    const rows=this.open().prepare('SELECT id,scope,kind,due FROM jobs WHERE due IS NOT NULL ORDER BY due').all() as unknown as Row[];
    return rows.filter(row=>this.canStart(row));
  }

  // Do not claim a new occurrence during handover. Already claimed jobs
  // keep their original transport and are allowed to finish.
  pause() {
    this.paused=true;
    clearTimeout(this.timer);
  }

  private arm(){
    clearTimeout(this.timer);
    if(this.paused)return;
    if(this.running.size>=4)return;
    try{
      const next=this.pending()[0]?.due;
      if(next==null)return;
      this.timer=setTimeout(()=>this.tick(),Math.min(300000,Math.max(0,next-Date.now())));
      this.timer.unref();
    }catch{this.storageError();}
  }

  tick(){
    clearTimeout(this.timer);
    if(this.paused)return;
    try{
      const now=Date.now();
      for(const item of this.pending()){
        if(!this.runner || this.running.size>=4 || item.due!>now)break;
        if(!this.canStart(item))continue;
        const db=this.open();
        const row=db.prepare('SELECT * FROM jobs WHERE id=? AND due=?').get(item.id,item.due) as unknown as Row|undefined;
        if(!row)continue;
        const groupId=this.targets.get(row.scope)!;
        const due=row.scheduled_due ?? row.due!,when=timing.parse(JSON.parse(row.rule));
        const next=nextRun(when,now,due);
        // Claim before making a billable call or sending a message. Never
        // replay an uncertain delivery after a crash or an ambiguous timeout.
        const claim=db.prepare("UPDATE jobs SET due=?,last=?,status='running',result=NULL,reply=NULL,expires=NULL,retry_count=0,scheduled_due=NULL WHERE id=? AND due=?")
          .run(next,now,row.id,row.due);
        if(!claim.changes)continue;
        const controller=new AbortController();
        const job:TimedJob={id:row.id,kind:row.kind,groupId,text:row.body,due,
          ...(row.kind==='agent' && {prompt:row.prompt ?? row.body}),
          replyTo:row.reply??undefined,expires:row.expires??undefined};
        const done=this.run(job,controller.signal,this.runner,when,row.retry_count).finally(()=>{
          this.running.delete(row.id);
          this.arm();
        });
        this.running.set(row.id,{controller,scope:row.scope,kind:row.kind,done});
        this.notify();
      }
      this.arm();
    }catch{this.storageError();}
  }

  private async run(job:TimedJob,signal:AbortSignal,runner:TimedRunner,when:Timing,attempt:number){
    let status='sent',startedEffect=false,retryable=false;
    const beginEffect=()=>{signal.throwIfAborted();startedEffect=true;};
    try{
      await runner(job,signal,value=>{
        beginEffect();
        this.open().prepare('UPDATE jobs SET result=? WHERE id=?').run(value.slice(0,4000),job.id);
      },beginEffect);
    }catch(error){
      status=signal.aborted?'cancelled':error instanceof BridgeError && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)?error.code:'failed';
      retryable=!startedEffect && attempt<2 &&
        (signal.aborted ? signal.reason===recovering : transient.has(status));
    }
    try{
      const now=Date.now();
      const next=nextRun(when,now,job.due);
      // Persist retry timing separately so neither restarts nor retries move
      // the interval anchor. Never queue a retry over the next regular run.
      const retryAt=now+60000;
      const retry=retryable && (next===null || retryAt<next);
      if (retry) status='retrying';
      const changed=this.open().prepare('UPDATE jobs SET status=?,due=?,retry_count=?,scheduled_due=?,reply=?,expires=? WHERE id=? AND status=?')
        .run(status,retry ? retryAt : next,retry ? attempt+1 : 0,retry ? job.due : null,
          retry ? job.replyTo ?? null : null,retry ? job.expires ?? null : null,job.id,'running');
      if(changed.changes)this.notify({groupId:job.groupId,id:job.id,status});
    }catch{this.storageError();}
  }

  async idle(){while(this.running.size)await Promise.all([...this.running.values()].map(r=>r.done));}

  async close(){
    this.bind([]);
    await this.idle();
    this.db?.close();
    this.db=undefined;
  }
}
