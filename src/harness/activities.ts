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
export class Activities {
  private db?:DatabaseSync;
  constructor(private readonly file:string,private readonly changed:()=>void) {}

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

  create(group:string,value:unknown) {
    const spec=activitySpec.parse(value);
    const id=randomBytes(4).toString('hex');
    this.open().prepare('INSERT INTO activities(id,room,spec) VALUES(?,?,?)')
      .run(id,hash(group),JSON.stringify(spec));
    this.changed();
    return id;
  }

  closeActivity(group:string,id:string) {
    if (!this.open().prepare('UPDATE activities SET closed=1 WHERE room=? AND id=?').run(hash(group),id).changes)
      throw new InputError('找不到这项群活动。');
    this.changed();
  }

  list(group:string):Activity[] {
    if (!this.db && !existsSync(this.file)) return [];
    const db=this.open();
    const rows=db.prepare('SELECT id,spec,closed FROM activities WHERE room=? ORDER BY rowid DESC LIMIT 20').all(hash(group));
    return rows.map(row=>{
      const spec=activitySpec.parse(JSON.parse(String(row.spec)));
      const counts=Array<number>(spec.kind==='poll'?spec.options.length:1).fill(0);
      for (const vote of db.prepare('SELECT choice,count(*) AS n FROM votes WHERE id=? GROUP BY choice').all(row.id!))
        counts[Number(vote.choice)-1]=Number(vote.n);
      return {id:String(row.id),detail:{...spec,counts,closed:!!row.closed}};
    });
  }

  act(group:string,user:string,source:string,action:ActivityAction) {
    const db=this.open();
    const member=sourceKey(group,user);
    const item=this.list(group).find(row=>row.id===action.id);
    if (!item || action.action==='read' || item.detail.closed) return item;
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
    this.changed();
    return this.list(group).find(row=>row.id===action.id);
  }

  withdraw(group:string,sources:readonly string[]) {
    if (!this.db && !existsSync(this.file)) return;
    const result=this.open().prepare('DELETE FROM votes WHERE id IN (SELECT id FROM activities WHERE room=?) '+
      'AND source IN (SELECT value FROM json_each(?))').run(hash(group),JSON.stringify(sources));
    if (result.changes) this.changed();
  }

  close() {this.db?.close();this.db=undefined;}
}
