import { watchConfig } from './tools/watch.js';
import { containsCredentials } from '../shared/sensitive-text.js';
import { InputError } from '../shared/errors.js';
import { currentTurnId,inTurn,newTurnId,originFor } from './turn.js';
import { idFor } from './member-id.js';
import { sourceKey } from '../shared/storage.js';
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
export type TimedJob={id:string;groupId:string;kind:'reminder'|'agent'|'watch';watch?:{url:string;baseline?:string;save:(fingerprint:string)=>void};text:string;prompt?:string;due:number;
  replyTo?:string;expires?:number};
export type TimedRunner=(job:TimedJob,signal:AbortSignal,save:(text:string)=>void,beginEffect:()=>void)=>Promise<void>;
const transient = new Set(['BRIDGE_EXIT','DISABLED','BUSY','RATE_LIMITED','TIMEOUT','TOOL_POLICY_CHANGED']);
const recovering = Symbol('transport-recovery');
type Row={
  id:string;scope:string;owner:string;kind:TimedJob['kind'];body:string;prompt:string|null;rule:string;
  baseline?:string|null;
  retry_count:number;scheduled_due:number|null;
  due:number|null;reply:string|null;expires:number|null;last:number|null;status:string;result:string|null;
};
const hash=(...items:string[])=>createHash('sha256').update(JSON.stringify(items)).digest('hex');
const unavailable='没有找到你在本会话中的这项任务。';
const activeLimit=8;
const retryStorageMs=60_000;
function readRule(rule:string):Timing|undefined {
  try {return timing.safeParse(JSON.parse(rule)).data;}
  catch {return;}
}
const retention=7*86400000;
const clean=(text:string)=>text.replace(/\s+/g,' ').slice(0,48);
const label=(kind:string)=>kind==='agent'?'定时任务':'提醒';

function origin(m:Sender,due:number){
  // Only the original request may receive a follow-up. Leave headroom at
  // the end of the passive reply window, and consume its sequence once.
  const expires=passiveUntil(m.groupId,m.timestamp) ?? 0;
  return due<expires ? {reply:m.id,expires} : {reply:null,expires:null};
}

// v0 reused prompt_archive_source for a reminder's body, even when the
// reminder was converted from an agent after a prompt-only edit. v1 could
// copy that guess into the title columns. Receipts do not prove authorship.
function migrateOrigins(db:DatabaseSync,columns:readonly string[]) {
  const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
  const missingTitle=!columns.includes('body_archive_source') || !columns.includes('body_source');
  if (version>=2 && !missingTitle) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!columns.includes('body_source')) db.exec('ALTER TABLE jobs ADD COLUMN body_source TEXT');
    if (!columns.includes('body_archive_source')) db.exec('ALTER TABLE jobs ADD COLUMN body_archive_source TEXT');
    // A reminder whose last edit supplied the body has matching archive
    // keys. A retime alone cannot establish that fact on an old database.
    db.exec(`UPDATE jobs SET body_source=COALESCE(body_source,source),
        body_archive_source=COALESCE(body_archive_source,archive_source)
      WHERE kind='reminder' AND prompt_archive_source=archive_source`);
    // v1 paused inherited active agents but could promote an ambiguous
    // reminder back to an agent. Require a joint title/instruction source.
    // Finished agents were never checked. Keep their original expiry.
    db.prepare(`UPDATE jobs SET
        status=CASE WHEN due IS NULL THEN 'unverified' ELSE 'needs_confirmation' END,
        last=CASE WHEN due IS NULL THEN COALESCE(last,?) ELSE last END,
        due=NULL,scheduled_due=NULL,reply=NULL,expires=NULL
      WHERE kind<>'watch' AND status NOT IN ('needs_confirmation','unverified')
        AND NOT (status='cancelled' AND body='' AND result IS NULL)
        AND NOT (
          (kind='reminder' AND source IS NOT NULL AND archive_source IS NOT NULL
            AND body_source IS source AND body_archive_source IS archive_source
            AND prompt_archive_source IS archive_source)
          OR (kind='agent' AND ? AND due IS NOT NULL
            AND body_source IS NOT NULL AND body_archive_source IS NOT NULL
            AND body_source IS prompt_source AND body_archive_source IS prompt_archive_source)
        )`).run(Date.now(),Number(version>=1 && !missingTitle));
    db.exec('PRAGMA user_version=2; COMMIT;');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class ScheduledTasks {
  private db?:DatabaseSync;
  private timer?:NodeJS.Timeout;
  private paused=false;
  private readonly pendingRecall=new Set<string>();
  private targets=new Map<string,string>();
  private runner?:TimedRunner;
  private agentReady=true;
  private readonly running=new Map<string,{controller:AbortController;scope:string;kind:TimedJob['kind'];done:Promise<void>}>();
  private warning='';

  constructor(private readonly file:string,
    private readonly notify:(event?:{groupId:string;id:string;status:string})=>void=()=>{},
    private readonly finished?:(id:string,status:string,unconfirmed:boolean)=>void) {}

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
        CREATE TABLE IF NOT EXISTS receipts(event TEXT PRIMARY KEY,created INTEGER NOT NULL,job TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS receipt_history ON receipts(job,created);`);
      const columns=db.prepare('PRAGMA table_info(jobs)').all().map(row=>String(row.name));
      if (!columns.includes('archive_source')) db.exec('ALTER TABLE jobs ADD COLUMN archive_source TEXT');
      if (!columns.includes('prompt_archive_source')) db.exec('ALTER TABLE jobs ADD COLUMN prompt_archive_source TEXT');
      if (!columns.includes('prompt_source')) db.exec('ALTER TABLE jobs ADD COLUMN prompt_source TEXT');
      if (!columns.includes('prompt')) db.exec('ALTER TABLE jobs ADD COLUMN prompt TEXT');
      if (!columns.includes('source')) db.exec('ALTER TABLE jobs ADD COLUMN source TEXT');
      if (!columns.includes('retry_count')) db.exec('ALTER TABLE jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0');
      if (!columns.includes('baseline')) db.exec('ALTER TABLE jobs ADD COLUMN baseline TEXT');
      if (!columns.includes('scheduled_due')) db.exec('ALTER TABLE jobs ADD COLUMN scheduled_due INTEGER');
      db.exec('CREATE INDEX IF NOT EXISTS jobs_legacy ON jobs(scope) WHERE due IS NOT NULL AND (archive_source IS NULL OR prompt_archive_source IS NULL)');
      migrateOrigins(db,columns);
      this.prune(db,Date.now());
      this.db=db;
      return db;
    }catch(e){db.close();throw e;}
  }

  private prune(db:DatabaseSync,now:number){
    db.prepare("DELETE FROM jobs WHERE due IS NULL AND status<>'needs_confirmation' AND last<?").run(now-retention);
    db.prepare('DELETE FROM receipts WHERE created<?').run(now-retention);
  }

  private storageError(){
    this.warning='定时任务存储异常，请检查本机文件。';
    this.notify();
  }

  private retryLater(){
    clearTimeout(this.timer);
    if (!this.paused && this.runner && this.targets.size)
      this.timer=setTimeout(()=>this.tick(),retryStorageMs).unref();
    this.storageError();
  }

  // If archive cleanup has not committed, wait before claiming any task
  // in that conversation. Other rooms remain independent.
  holdForRecall(group:string,blocked:boolean) {
    const scope=hash(group);
    if (blocked) this.pendingRecall.add(scope);
    else this.pendingRecall.delete(scope);
    this.arm();
  }

  // Only a live adapter supplies target addresses. Models and persisted
  // instructions never choose a conversation, account or recipient.
  bind(groups:string[],runner?:TimedRunner,reconnecting=false,agentReady=true){
    this.agentReady=agentReady;
    this.targets=new Map(groups.map(group=>[hash(group),group]));
    this.runner=runner;
    for(const work of this.running.values())if(!this.targets.has(work.scope))work.controller.abort(reconnecting ? recovering : undefined);
    this.arm();
  }

  // Older rows use a salted digest. Only a verified original message ID
  // can recover that association. Never guess the source from task text.
  private reconcileLegacy(db:DatabaseSync,group?:string) {
    const rows=db.prepare(`SELECT id,scope,owner,source,prompt_source,reply FROM jobs
      WHERE kind<>'watch' AND due IS NOT NULL AND (archive_source IS NULL OR prompt_archive_source IS NULL)`).all();
    for (const row of rows) {
      const room=group && hash(group)===row.scope ? group : this.targets.get(String(row.scope));
      if (!room) continue;
      const id=row.reply;
      if (typeof id==='string' && hash(String(row.scope),String(row.owner),id)===row.source &&
          row.prompt_source===row.source) {
        const key=sourceKey(room,id);
        db.prepare('UPDATE jobs SET archive_source=?,prompt_archive_source=?,body_archive_source=? WHERE id=?').run(key,key,key,row.id!);
      } else {
        db.prepare("UPDATE jobs SET status='needs_confirmation',due=NULL,scheduled_due=NULL,reply=NULL,expires=NULL,result=NULL WHERE id=?").run(row.id!);
      }
    }
  }

  withdraw(group:string,messageId:string,user:string) {
    return this.withdrawLinked(group,[sourceKey(group,messageId)],[messageId],hash(group,user));
  }

  // Only trusted recall paths pass scoped IDs, never model arguments. Keep
  // the source of frozen instructions even after another message retimes them.
  withdrawLinked(group:string,sources:readonly string[],liveIds:readonly string[]=[],owner?:string) {
    if (!sources.length || (!this.db && !existsSync(this.file))) return;
    const scope=hash(group);
    try {
      const db=this.open();
      this.reconcileLegacy(db,group);
      const keys=JSON.stringify(sources);
      const legacy=new Set<string>();
      if (owner) for (const id of liveIds) legacy.add(hash(scope,owner,id));
      else if (liveIds.length) {
        for (const row of db.prepare('SELECT DISTINCT owner FROM jobs WHERE scope=? AND (archive_source IS NULL OR (prompt IS NOT NULL AND prompt_archive_source IS NULL))').all(scope))
          for (const id of liveIds) legacy.add(hash(scope,String(row.owner),id));
      }
      const previous=JSON.stringify([...legacy]);
      // A cancelled attempt can still have a next occurrence and a saved
      // result. Only a fully scrubbed withdrawal is safe to skip on replay.
      const rows=db.prepare(`UPDATE jobs SET due=NULL,status='cancelled',last=?,body='',prompt=NULL,result=NULL,reply=NULL,
          expires=NULL,scheduled_due=NULL,retry_count=0
        WHERE scope=? AND (? IS NULL OR owner=?)
        AND (status<>'cancelled' OR due IS NOT NULL OR body<>'' OR prompt IS NOT NULL OR result IS NOT NULL)
        AND (archive_source IN (SELECT value FROM json_each(?))
        OR prompt_archive_source IN (SELECT value FROM json_each(?)) OR body_archive_source IN (SELECT value FROM json_each(?))
        OR source IN (SELECT value FROM json_each(?)) OR prompt_source IN (SELECT value FROM json_each(?))
        OR body_source IN (SELECT value FROM json_each(?)))
        RETURNING id`).all(Date.now(),scope,owner??null,owner??null,keys,keys,keys,previous,previous,previous);
      if (!rows.length) return;
      for (const row of rows) this.running.get(String(row.id))?.controller.abort();
      this.notify();
      this.arm();
    } catch { this.storageError(); return false; }
  }

  forget(group:string){
    const scope=hash(group);
    this.targets.delete(scope);
    this.pendingRecall.delete(scope);
    for(const work of this.running.values())if(work.scope===scope)work.controller.abort();
    if(this.db || existsSync(this.file)){
      try{this.open().prepare('DELETE FROM jobs WHERE scope=?').run(scope);}
      catch{this.storageError();}
    }
    this.arm();
  }

  subscribe(group:string,raw:unknown) {
    const {url,minutes,title}=watchConfig.parse(raw);
    const scope=hash(group);
    if (!this.targets.has(scope) || !this.runner || containsCredentials(title) || containsCredentials(url))
      throw new InputError('当前会话或订阅内容不可用。');
    const db=this.open();
    const id=randomBytes(5).toString('hex');
    const rule={everyMinutes:minutes};
    const created=db.prepare(`INSERT INTO jobs(id,scope,owner,kind,body,prompt,rule,due,status)
      SELECT ?,?,?,'watch',?,?,?,?,'waiting' WHERE NOT EXISTS
      (SELECT 1 FROM jobs WHERE scope=? AND kind='watch' AND prompt=?)`)
      .run(id,scope,'console',title,url,JSON.stringify(rule),Date.now(),scope,url);
    if (!created.changes) throw new InputError('这个会话已有同一网页的订阅。');
    this.notify();
    this.arm();
  }

  unsubscribe(group:string,id:string) {
    const removed=this.open().prepare("DELETE FROM jobs WHERE scope=? AND kind='watch' AND id=?").run(hash(group),id);
    if (!removed.changes) throw new InputError('订阅已失效。');
    this.running.get(id)?.controller.abort();
    this.notify();
    this.arm();
  }

  snapshot(){
    type Occurrence={at:number;count:number};
    const rows:{group:string;id:string;kind:string;due:number|null;status:string;last:number|null;upcoming:Occurrence[];title?:string;url?:string}[]=[];
    const buckets=new Map<string,Occurrence[]>();
    const now=Date.now();
    if(this.db || existsSync(this.file)){
      try{
        const recent=this.open().prepare('SELECT id,scope,kind,due,last,status,rule,scheduled_due,body,prompt FROM jobs WHERE status<>\'unverified\' AND (due IS NOT NULL OR status=\'needs_confirmation\' OR last>=?) ORDER BY due IS NULL,due,last DESC')
          .all(Date.now()-retention) as unknown as Row[];
        for(const row of recent){
          const group=this.targets.get(row.scope);
          if(!group)continue;
          const status=this.status(row);
          const upcoming:Occurrence[]=[];
          const paused=!this.agentReady && row.kind==='agent' && row.due!==null && !this.running.has(row.id);
          rows.push({group,id:row.id,kind:row.kind,due:row.due,last:row.last,status,upcoming,...(row.kind==='watch' && {title:row.body,url:row.prompt??''}),...(paused && {paused})});
          if (!row.due || status==='needs_confirmation') continue;
          const rule=readRule(row.rule);
          if (!rule) continue;
          // Retry timestamps are not part of the nominal recurrence.
          let at:number|null=row.scheduled_due ?? row.due;
          if (status==='retrying' || at<now) at=nextRun(rule,Math.max(at,now),at);
          while (at!==null && upcoming.length<3) {
            const slot=group+'@'+Math.floor(at/60000);
            const bucket=buckets.get(slot)??[];
            const occurrence={at,count:1};
            upcoming.push(occurrence);
            bucket.push(occurrence);
            buckets.set(slot,bucket);
            at=nextRun(rule,at,at);
          }
        }
      }catch{this.warning='定时任务存储异常，请检查本机文件。';}
    }
    for (const bucket of buckets.values()) for (const item of bucket) item.count=bucket.length;
    return {rows,warning:this.warning};
  }

  private status(row:Row){
    if(row.status==='running' && !this.running.has(row.id))return 'interrupted';
    return row.status;
  }

  private summary(row:Row){
    if (row.status==='needs_confirmation') return label(row.kind)+' · 旧任务来源无法验证，已暂停。请重新指定时间和完整内容，或取消。';
    if (row.status==='cancelled' && !row.body) return label(row.kind)+' · 原消息已撤回，已停止';
    const when=readRule(row.rule);
    if (!when) return [label(row.kind),'时间规则无效',clean(row.body)].join(' · ');
    const status=this.status(row);
    const progress=status==='waiting'?'':status==='sent'?'已发送':status==='running'?'执行中':
      status==='cancelled'?'本次已停止':status==='retrying'?'等待重试':status==='interrupted'?'上次中断':row.result?'发送未确认，可查结果':'执行失败';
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
    if(this.pendingRecall.has(scope))return report('撤回记录尚未同步，定时任务暂不可用。');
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
          FROM jobs WHERE scope=? AND owner=? AND status<>'unverified'
          ORDER BY due IS NULL,(status='needs_confirmation') DESC,changed DESC,jobs.rowid DESC LIMIT 12`)
          .all(scope,owner) as unknown as (Row & {changed:number|null})[];
        const entries=rows.map(row=>({id:row.id,description:this.summary(row),changed:row.changed?beijing(row.changed):undefined}));
        return report(entries.length?entries.map(e=>e.description).join('\n'):'你在这里还没有定时任务。',{entries,purpose:tool.purpose});
      }
      const row=tool.action==='create'?undefined:db.prepare('SELECT * FROM jobs WHERE id=? AND scope=? AND owner=?')
        .get(tool.id,scope,owner) as unknown as Row|undefined;
      if(tool.action!=='create' && (!row || row.status==='unverified'))return report(unavailable);
      if(tool.action==='result')return report(row!.status==='needs_confirmation' ? this.summary(row!) : row!.result??this.summary(row!));
      const event=hash(scope,owner,sender.id);
      const receipt=db.prepare('SELECT job FROM receipts WHERE event=?').get(event);
      if(receipt)return report('这条请求已经处理过了。',{id:String(receipt.job)});
      const id=row?.id??randomBytes(5).toString('hex');
      let response:Result;
      db.exec('BEGIN IMMEDIATE');
      try{
        if(tool.action==='cancel'){
          db.prepare('DELETE FROM jobs WHERE id=? AND scope=? AND owner=?').run(id,scope,owner);
          const title=clean(row!.body).trim();
          response=report(row!.status==='needs_confirmation'?'已取消旧任务。':
            title?'已取消「'+title+'」。':'已取消该任务。',{id,committed:true});
        }else{
          if(!row || row.status==='needs_confirmation'){
            const usage=db.prepare('SELECT COUNT(*) AS total, COUNT(CASE WHEN owner=? THEN 1 END) AS mine FROM jobs WHERE scope=? AND due IS NOT NULL')
              .get(owner,scope)!;
            if(Number(usage.mine)>=activeLimit || Number(usage.total)>=64){
              db.exec('ROLLBACK');
              return report('定时任务已满，请先取消不再需要的任务。');
            }
          }
          const confirming=row?.status==='needs_confirmation';
          if (confirming && (!tool.when || !tool.text || ((tool.kind??row!.kind)==='agent' && !tool.prompt))) {
            db.exec('ROLLBACK');
            return report('旧任务来源无法验证，已暂停。请重新指定时间和完整内容。');
          }
          if(row && (this.running.has(id) || (row.due===null && !confirming))){
            db.exec('ROLLBACK');
            return report('该任务正在执行或已结束，无法修改。');
          }
          const when=tool.when?resolveMorning(tool.when,sender.text??'',sender.timestamp)
            :readRule(row!.rule);
          if (!when) {
            db.exec('ROLLBACK');
            return report('原任务的时间规则无效，请重新指定时间。');
          }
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
          const key=sourceKey(sender.groupId,sender.id);
          // A prompt-only edit must not take ownership of the old title.
          // A reminder has no separate prompt, so its instructions follow the body.
          const titleChanged=Number(tool.text!==undefined);
          const promptChanged=Number(tool.prompt!==undefined);
          db.prepare(`UPDATE jobs SET
            body_source=CASE WHEN ? THEN ? ELSE body_source END,
            body_archive_source=CASE WHEN ? THEN ? ELSE body_archive_source END,
            prompt_source=CASE WHEN prompt IS NULL THEN NULL WHEN ? THEN ? ELSE prompt_source END,
            prompt_archive_source=CASE WHEN ? THEN ? WHEN prompt IS NULL THEN body_archive_source ELSE prompt_archive_source END,
            source=?,archive_source=? WHERE id=?`)
            .run(titleChanged,event,titleChanged,key,promptChanged,event,promptChanged||titleChanged,key,event,key,id);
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

  private parallel=maxBackgroundRequests;
  configure(parallel:number) {
    if (this.parallel===parallel) return;
    this.parallel=parallel;
    this.arm();
  }

  private canStart(row:Row) {
    if(this.running.size>=this.parallel+2 || this.pendingRecall.has(row.scope) || !this.targets.has(row.scope) || this.running.has(row.id))return false;
    if(row.kind==='reminder')return true;
    if(row.kind==='agent' && !this.agentReady)return false;
    // Leave room for clock-only reminders while long searches are in progress.
    const agents=[...this.running.values()].filter(w=>w.kind!=='reminder');
    return agents.length<this.parallel && agents.every(w=>w.scope!==row.scope);
  }

  private pending(){
    if(!this.runner || !this.targets.size || (!this.db && !existsSync(this.file)))return [];
    const db=this.open();
    this.reconcileLegacy(db);
    const rows=db.prepare('SELECT id,scope,kind,due FROM jobs WHERE due IS NOT NULL ORDER BY due').all() as unknown as Row[];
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
    if(this.running.size>=this.parallel+2)return;
    try{
      const next=this.pending()[0]?.due;
      if(this.warning && this.runner && this.targets.size) {
        this.warning='';
        this.notify();
      }
      if(next==null)return;
      this.timer=setTimeout(()=>this.tick(),Math.min(300000,Math.max(0,next-Date.now())));
      this.timer.unref();
    }catch{this.retryLater();}
  }

  tick(){
    clearTimeout(this.timer);
    if(this.paused)return;
    try{
      const now=Date.now();
      for(const item of this.pending()){
        if(!this.runner || this.running.size>=this.parallel+2 || item.due!>now)break;
        if(!this.canStart(item))continue;
        const db=this.open();
        const row=db.prepare('SELECT * FROM jobs WHERE id=? AND due=?').get(item.id,item.due) as unknown as Row|undefined;
        if(!row)continue;
        const groupId=this.targets.get(row.scope)!;
        const due=row.scheduled_due ?? row.due!;
        const when=readRule(row.rule);
        let next:number|null;
        try {
          if (!when) throw new RangeError('Invalid rule.');
          next=nextRun(when,now,due);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          // Match the actual wake-up, not the original interval anchor of a retry.
          const failed=db.prepare("UPDATE jobs SET due=NULL,status='failed',last=?,scheduled_due=NULL,"+
            'retry_count=0,reply=NULL,expires=NULL WHERE id=? AND due=? AND rule=?')
            .run(now,row.id,row.due,row.rule);
          if (failed.changes) this.notify({groupId,id:row.id,status:'failed'});
          continue;
        }
        // Claim before making a billable call or sending a message. Never
        // replay an uncertain delivery after a crash or an ambiguous timeout.
        const claim=db.prepare("UPDATE jobs SET due=?,last=?,status='running',result=NULL,reply=NULL,expires=NULL,retry_count=0,scheduled_due=NULL WHERE id=? AND due=?")
          .run(next,now,row.id,row.due);
        if(!claim.changes)continue;
        const controller=new AbortController();
        const job:TimedJob={id:row.id,kind:row.kind,groupId,text:row.body,due,
          ...(row.kind==='agent' && {prompt:row.prompt ?? row.body}),
          replyTo:row.reply??undefined,expires:row.expires??undefined};
        if (row.kind==='watch') job.watch={
          url:row.prompt??'',baseline:row.baseline??undefined,
          save:fingerprint=>{
            controller.signal.throwIfAborted();
            const result=db.prepare("UPDATE jobs SET baseline=? WHERE id=? AND status='running'").run(fingerprint,row.id);
            if (!result.changes) throw new BridgeError('CANCELLED','Subscription removed.');
          },
        };
        // The timer inherits the context of whoever last rearmed it.
        // Each firing owns a new trace, even for a text-only reminder.
        const runner=this.runner;
        const origin=originFor(groupId,'scheduled',row.owner==='console'?[]:[idFor(row.owner)]);
        const done=inTurn(newTurnId(),()=>this.run(job,controller.signal,runner,when,row.retry_count),origin).finally(()=>{
          this.running.delete(row.id);
          this.arm();
        });
        this.running.set(row.id,{controller,scope:row.scope,kind:row.kind,done});
        this.notify();
      }
      this.arm();
    }catch{this.retryLater();}
  }

  private async run(job:TimedJob,signal:AbortSignal,runner:TimedRunner,when:Timing,attempt:number){
    let status='sent',startedEffect=false,retryable=false,retryMs=60000;
    let sending=false;
    const beginEffect=()=>{signal.throwIfAborted();startedEffect=true;};
    try{
      await runner(job,signal,value=>{
        beginEffect();
        sending=true;
        this.open().prepare('UPDATE jobs SET result=? WHERE id=?').run(value.slice(0,4000),job.id);
      },beginEffect);
      if (job.watch && !startedEffect) status='unchanged';
    }catch(error){
      status=signal.aborted?'cancelled':error instanceof BridgeError && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)?error.code:'failed';
      const detail=error instanceof BridgeError ? error.transport : undefined;
      const modelFailure=job.kind==='agent' && (status==='NETWORK_ERROR' || status==='PROVIDER_ERROR') &&
        !!detail?.retryable && ['network','overload','api_error','rate_limit','timeout'].includes(detail.kind);
      retryable=!startedEffect && attempt<2 &&
        (signal.aborted ? signal.reason===recovering : transient.has(status) || modelFailure);
      retryMs=Math.max(retryMs,detail?.retryAfterMs ?? 0);
    }
    try{
      const now=Date.now();
      const next=nextRun(when,now,job.due);
      // Persist retry timing separately so neither restarts nor retries move
      // the interval anchor. Never queue a retry over the next regular run.
      const retryAt=now+retryMs;
      const retry=retryable && (next===null || retryAt<next);
      if (retry) status='retrying';
      const changed=this.open().prepare('UPDATE jobs SET status=?,due=?,retry_count=?,scheduled_due=?,reply=?,expires=? WHERE id=? AND status=?')
        .run(status,retry ? retryAt : next,retry ? attempt+1 : 0,retry ? job.due : null,
          retry ? job.replyTo ?? null : null,retry ? job.expires ?? null : null,job.id,'running');
      if(changed.changes)this.notify({groupId:job.groupId,id:job.id,status});
    }catch{this.storageError();}
    finally {
      const id=currentTurnId();
      if (id) this.finished?.(id,status,sending && status!=='sent');
    }
  }

  async idle(){while(this.running.size)await Promise.all([...this.running.values()].map(r=>r.done));}

  async close(){
    this.bind([]);
    await this.idle();
    this.db?.close();
    this.db=undefined;
  }
}
