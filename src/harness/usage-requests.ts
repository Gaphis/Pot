import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { InputError } from '../shared/errors.js';
import type { LedgerQuery } from './usage-reader.js';
import { readRequest,request,skippedWarning,type UsageRequest } from './usage-record.js';
import { safeAttempt,safeFailureCode,safeRetryDelay,safeTransport } from '../shared/model-diagnostics.js';
import { duration } from './usage-diagnostics.js';
import { openDatabase } from './sqlite.js';
import { requestIdentity } from './turn.js';
import { groupUsage,usageReport } from './usage-report.js';
import type { UsageEvent } from './models.js';

const maxPending=1000;

// Only the identified export joins the local identity table. Normal reads
// return the per-attempt projection with scoped member labels.
export class UsageRequests {
  private db?:DatabaseSync;
  private insert?:ReturnType<DatabaseSync['prepare']>;
  private identify?:ReturnType<DatabaseSync['prepare']>;
  private pending:{data:string;identity?:string}[]=[];
  private dropped=0;
  private writeWarning='';
  private readWarning='';
  private readonly readers=new Set<Worker>();
  get warning() {
    return [this.writeWarning,this.readWarning,
      this.dropped ? '用量待写队列已满，已丢弃 '+this.dropped+' 条最早的未保存记录。' : ''].filter(Boolean).join(' ');
  }
  constructor(private readonly file:string) {}

  private open() {
    if (this.db) return this.db;
    const db=openDatabase(this.file);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS requests_by_scope ON requests(json_extract(data,'$.origin.scope')) WHERE json_valid(data);
        CREATE INDEX IF NOT EXISTS requests_by_time ON requests(json_extract(data,'$.time')) WHERE json_valid(data);
        DROP INDEX IF EXISTS requests_scope;
        CREATE TABLE IF NOT EXISTS request_identities(
          request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE, data TEXT NOT NULL
        );`);
      this.insert=db.prepare('INSERT INTO requests(data) VALUES(?)');
      this.identify=db.prepare('INSERT INTO request_identities(request_id,data) VALUES(?,?)');
      return this.db=db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  record(event:UsageEvent,time:number) {
    if (!event.usage) return;
    const {bridge,provider,model}=event.target;
    const row=request.safeParse({
      time,durationMs:duration(event.durationMs),turnId:event.turnId,
      role:event.role,task:event.task,phase:event.phase,sessionTag:event.sessionTag,origin:event.origin,
      bridge,provider,model,attempt:safeAttempt(event.attempt)??1,failed:event.failed,
      failureCode:event.failed ? safeFailureCode(event.failureCode??event.drawError)??'MODEL_ERROR' : undefined,
      retryCause:safeFailureCode(event.retryCause),retryDelayMs:safeRetryDelay(event.retryDelayMs),
      transport:safeTransport(event.transport),usage:event.usage,
    });
    if (!row.success) {
      this.writeWarning='请求用量格式异常，未能保存该次明细。';
      return;
    }
    const identity=requestIdentity(event.origin);
    if (this.pending.length===maxPending) {
      this.pending.shift();
      this.dropped++;
    }
    this.pending.push({data:JSON.stringify(row.data),identity:identity && JSON.stringify(identity)});
    this.flush();
  }

  flush() {
    if (!this.pending.length) return;
    try {
      const db=this.open();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const {data,identity} of this.pending) {
          const {lastInsertRowid}=this.insert!.run(data);
          if (identity) this.identify!.run(lastInsertRowid,identity);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      this.pending=[];
      this.writeWarning='';
    } catch {
      this.writeWarning='请求用量明细写入失败，请检查本机存储。';
    }
  }

  private read() {
    this.flush();
    if (this.pending.length) throw Error('Usage records could not be saved.');
    return this.open();
  }

  private async background<T>(query:LedgerQuery):Promise<T> {
    if (this.readers.size>=2) throw new InputError('用量查询繁忙，请稍后再试。');
    const worker=new Worker(new URL('./usage-reader.js',import.meta.url),{
      workerData:{file:this.file,query},execArgv:[],env:{},
    });
    this.readers.add(worker);
    try {
      return await new Promise<T>((resolve,reject)=>{
        worker.once('error',reject);
        worker.once('exit',()=>reject(Error('Usage reader exited.')));
        worker.once('message',message=>{
          if (message.error) reject(new InputError(message.error));
          else if (message.data===undefined) reject(Error('Usage read failed.'));
          else resolve(message.data);
        });
      });
    } finally {
      this.readers.delete(worker);
      void worker.terminate();
    }
  }

  page(before?:number) {
    const db=this.read();
    const rows=db.prepare('SELECT id,data FROM requests WHERE id<? ORDER BY id DESC').iterate(before??Number.MAX_SAFE_INTEGER);
    const items:(UsageRequest & {id:number})[]=[];
    let skipped=0,next:number|undefined;
    for (const row of rows) {
      const data=readRequest(row.data);
      if (!data) {skipped++;continue;}
      if (items.length===50) {next=items.at(-1)!.id;break;}
      items.push({id:Number(row.id),...data});
    }
    this.readWarning=skippedWarning(skipped);
    return {items,next,...(this.warning && {warning:this.warning})};
  }

  private get storageWarning() {
    return [this.writeWarning,this.dropped?'待写队列曾溢出，已丢弃 '+this.dropped+' 条记录。':''].filter(Boolean).join(' ');
  }

  report(body:unknown,exporting:boolean) {
    const result=usageReport(this.read(),body,exporting,this.storageWarning);
    if (typeof result!=='string') this.readWarning=skippedWarning(result.skipped);
    return result;
  }

  async consoleReport(body:unknown,exporting:boolean) {
    const db=this.read();
    if (Number(db.prepare('SELECT max(id) AS id FROM requests').get()?.id??0)<=1000)
      return this.report(body,exporting);
    const result=await this.background<ReturnType<typeof usageReport>>({body,exporting,warning:this.storageWarning});
    if (typeof result!=='string') this.readWarning=skippedWarning(result.skipped);
    return result;
  }

  group(groupId:string) {
    const result=groupUsage(this.read(),groupId);
    if (result.skipped) this.readWarning=skippedWarning(result.skipped);
    return result;
  }

  async chatGroup(groupId:string) {
    const db=this.read();
    if (Number(db.prepare('SELECT max(id) AS id FROM requests').get()?.id??0)<=1000) return this.group(groupId);
    const result=await this.background<ReturnType<typeof groupUsage>>({groupId});
    if (result.skipped) this.readWarning=skippedWarning(result.skipped);
    return result;
  }

  close() {
    for (const reader of this.readers) void reader.terminate();
    this.db?.close();
    this.db=undefined;
    this.insert=this.identify=undefined;
  }
}
