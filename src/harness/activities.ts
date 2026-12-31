import { randomBytes } from 'node:crypto';
import { mkdirSync,existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { activitySpec,type ActivitySnapshot } from '../shared/group-activity.js';
import { hash,sourceKey } from '../shared/storage.js';
import { InputError } from '../shared/errors.js';
import { openDatabase } from './sqlite.js';

export type ActivityAction={id:string;action:'read'|'join'|'leave';choice?:number};
type Activity={id:string;detail:ActivitySnapshot};
type ActivityRow={id:string;spec:string;closed:number};
const unavailable='群活动存储暂不可用，请检查本机活动数据库。';

export class Activities {
  private db?:DatabaseSync;
  private readonly warnings=new Map<string,string>();
  constructor(private readonly file:string,private readonly changed:()=>void) {}

  warning(group:string) {return this.warnings.get(hash(group));}

  private warn(group:string,reason?:string) {
    const key=hash(group);
    if (this.warnings.get(key)===reason) return;
    if (reason) this.warnings.set(key,reason);
    else this.warnings.delete(key);
    this.changed();
  }

  private open() {
    if (this.db) return this.db;
    mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
    const db=openDatabase(this.file);
    try {
      db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS activities(
          id TEXT PRIMARY KEY,room TEXT NOT NULL,spec TEXT NOT NULL,closed INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS votes(
          id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
          member TEXT NOT NULL,choice INTEGER NOT NULL,source TEXT NOT NULL,
          PRIMARY KEY(id,member));
        CREATE INDEX IF NOT EXISTS activity_room ON activities(room);`);
      return this.db=db;
    } catch(error) {db.close();throw error;}
  }

  private use<T>(group:string,work:(db:DatabaseSync)=>T) {
    try {
      const result=work(this.open());
      if (this.warning(group)===unavailable) this.warn(group);
      return result;
    } catch (error) {
      if (error instanceof InputError) throw error;
      this.warn(group,unavailable);
      this.close();
      throw new InputError(unavailable);
    }
  }

  create(group:string,value:unknown) {
    const spec=activitySpec.parse(value);
    const id=randomBytes(4).toString('hex');
    this.use(group,db=>db.prepare('INSERT INTO activities(id,room,spec) VALUES(?,?,?)')
      .run(id,hash(group),JSON.stringify(spec)));
    this.changed();
    return id;
  }

  closeActivity(group:string,id:string) {
    const result=this.use(group,db=>db.prepare('UPDATE activities SET closed=1 WHERE room=? AND id=?')
      .run(hash(group),id));
    if (!result.changes) throw new InputError('找不到这项群活动。');
    this.changed();
  }

  private project(db:DatabaseSync,row:ActivityRow):Activity|undefined {
    let raw:unknown;
    try {raw=JSON.parse(row.spec);} catch {return;}
    const spec=activitySpec.safeParse(raw).data;
    if (!spec) return;
    const counts=Array<number>(spec.kind==='poll'?spec.options.length:1).fill(0);
    for (const vote of db.prepare('SELECT choice,count(*) AS n FROM votes WHERE id=? GROUP BY choice').all(row.id)) {
      const index=Number(vote.choice)-1;
      if (!Number.isInteger(index) || index<0 || index>=counts.length) return;
      counts[index]=Number(vote.n);
    }
    return {id:row.id,detail:{...spec,counts,closed:!!row.closed}};
  }

  private find(db:DatabaseSync,group:string,id:string) {
    const row=db.prepare('SELECT id,spec,closed FROM activities WHERE room=? AND id=?')
      .get(hash(group),id) as ActivityRow|undefined;
    if (!row) return;
    const item=this.project(db,row);
    if (!item) {
      this.warn(group,'部分群活动记录无法读取，已保留原始记录。');
      throw new InputError('这项活动的记录无法读取。');
    }
    return item;
  }

  get(group:string,id:string) {
    if (!this.db && !existsSync(this.file)) return;
    return this.use(group,db=>this.find(db,group,id));
  }

  history(group:string,before?:number) {
    if (!this.db && !existsSync(this.file)) return {items:[]};
    return this.use(group,db=>{
      const rows=db.prepare('SELECT rowid,id,spec,closed FROM activities WHERE room=? AND closed=1 '+
        'AND rowid<? ORDER BY rowid DESC LIMIT 21').all(hash(group),before??Number.MAX_SAFE_INTEGER) as
        (ActivityRow & {rowid:number})[];
      const page=rows.slice(0,20);
      const items=page.flatMap(row=>this.project(db,row)??[]);
      if (items.length!==page.length) this.warn(group,'部分群活动记录无法读取，已保留原始记录。');
      return {items,before:rows.length>20?page.at(-1)!.rowid:undefined};
    });
  }

  // Closed activities have a separate history budget. An explicit ID can
  // still address any earlier row, including a closed one.
  list(group:string,includeHistory=true):Activity[] {
    if (!this.db && !existsSync(this.file)) {
      this.warn(group);
      return [];
    }
    try {
      return this.use(group,db=>{
        const room=hash(group);
        const rows=db.prepare('SELECT id,spec,closed FROM activities WHERE room=? AND closed=0 ORDER BY rowid DESC')
          .all(room) as ActivityRow[];
        const items=rows.flatMap(row=>this.project(db,row)??[]);
        this.warn(group,items.length===rows.length?undefined:'部分群活动记录无法读取，已保留原始记录。');
        return includeHistory ? [...items,...this.history(group).items] : items;
      });
    } catch {return [];}
  }

  act(group:string,user:string,source:string,action:ActivityAction) {
    const member=sourceKey(group,user);
    return this.use(group,db=>{
      db.exec('BEGIN IMMEDIATE');
      try {
        const item=this.find(db,group,action.id);
        if (!item || action.action==='read' || item.detail.closed) {
          db.exec('COMMIT');
          return item;
        }
        if (action.action==='leave') {
          db.prepare('DELETE FROM votes WHERE id=? AND member=?').run(action.id,member);
        } else {
          const choice=action.choice??1;
          if (item.detail.kind==='poll' ? !Number.isInteger(choice) || !action.choice || choice<1 || choice>item.detail.options.length : action.choice!==undefined)
            throw new InputError('请指定有效选项。');
          db.prepare('INSERT INTO votes(id,member,choice,source) VALUES(?,?,?,?) '+
            'ON CONFLICT(id,member) DO UPDATE SET choice=excluded.choice,source=excluded.source')
            .run(action.id,member,choice,sourceKey(group,source));
        }
        const updated=this.find(db,group,action.id);
        db.exec('COMMIT');
        this.changed();
        return updated;
      } catch(error){db.exec('ROLLBACK');throw error;}
    });
  }

  withdraw(group:string,sources:readonly string[]) {
    if (!this.db && !existsSync(this.file)) return;
    const result=this.use(group,db=>db.prepare('DELETE FROM votes WHERE id IN (SELECT id FROM activities WHERE room=?) '+
      'AND source IN (SELECT value FROM json_each(?))').run(hash(group),JSON.stringify(sources)));
    if (result.changes) this.changed();
  }

  close() {this.db?.close();this.db=undefined;}
}
