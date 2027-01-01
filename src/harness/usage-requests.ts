import type { DatabaseSync } from 'node:sqlite';
import { request } from './usage-record.js';
import { safeAttempt,safeFailureCode,safeRetryDelay,safeTransport } from '../shared/model-diagnostics.js';
import { duration } from './usage-diagnostics.js';
import { openDatabase } from './sqlite.js';
import { requestIdentity } from './turn.js';
import { groupUsage,usageReport } from './usage-report.js';
import type { UsageEvent } from './models.js';

// Only the identified export joins the local identity table. Normal reads
// return the per-attempt projection with scoped member labels.
export class UsageRequests {
  private db?:DatabaseSync;
  private insert?:ReturnType<DatabaseSync['prepare']>;
  private identify?:ReturnType<DatabaseSync['prepare']>;
  private pending:{data:string;identity?:string}[]=[];
  warning='';
  constructor(private readonly file:string) {}

  private open() {
    if (this.db) return this.db;
    const db=openDatabase(this.file);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS requests_scope ON requests(json_extract(data,'$.origin.scope'));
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
      this.warning='请求用量格式异常，未能保存该次明细。';
      return;
    }
    const identity=requestIdentity(event.origin);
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
      this.warning='';
    } catch {
      this.warning='请求用量明细写入失败，请检查本机存储。';
    }
  }

  page(before?:number) {
    const db=this.open();
    const rows=before===undefined ? db.prepare('SELECT id,data FROM requests ORDER BY id DESC LIMIT 51').all() :
      db.prepare('SELECT id,data FROM requests WHERE id<? ORDER BY id DESC LIMIT 51').all(before);
    const items=rows.slice(0,50).map(row=>({id:Number(row.id),...request.parse(JSON.parse(String(row.data)))}));
    return {items,next:rows.length>50 ? items.at(-1)!.id : undefined};
  }

  report(body:unknown,exporting:boolean) {
    return usageReport(this.open(),body,exporting);
  }

  group(groupId:string) {
    return groupUsage(this.open(),groupId);
  }

  close() {
    this.db?.close();
    this.db=undefined;
    this.insert=this.identify=undefined;
  }
}
