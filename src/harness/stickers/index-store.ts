import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../sqlite.js';
import { InputError } from '../../shared/errors.js';
import { keywords } from './matching.js';
import type { Format, StoredImage } from './files.js';

export const unusedMs=30*86400000;
const dayNumber=(at:number)=>Math.floor((at+8*3600000)/86400000);
export interface StickerRow {
  scope:string;
  digest:string;
  format:Format;
  tags:string;
  favorite:number;
  enabled:number;
  seen:number;
  uses:number;
  created:number;
  lastUsed:number|null;
}

// The blob is shared, the grant and usage counters are not. Deleting one
// grant cascades only to that scope's search terms and source references.
export class StickerIndex {
  private handle?:DatabaseSync;
  constructor(private readonly file:string) {}

  get exists() {return !!this.handle || existsSync(this.file);}
  close() {this.handle?.close();this.handle=undefined;}

  private get db() {
    if (this.handle) return this.handle;
    mkdirSync(dirname(this.file),{recursive:true,mode:0o700});
    const existing=lstatSync(this.file,{throwIfNoEntry:false});
    if (existing && !existing.isFile()) throw new Error('Invalid sticker database.');
    const db=openDatabase(this.file,'NORMAL');
    try {
      db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS stickers(
          scope TEXT NOT NULL,digest TEXT NOT NULL,format TEXT NOT NULL,tags TEXT NOT NULL,
          favorite INTEGER NOT NULL DEFAULT 0,enabled INTEGER NOT NULL DEFAULT 1,
          seen INTEGER NOT NULL DEFAULT 0,uses INTEGER NOT NULL DEFAULT 0,
          created INTEGER NOT NULL,lastUsed INTEGER,PRIMARY KEY(scope,digest));
        CREATE INDEX IF NOT EXISTS unused ON stickers(coalesce(lastUsed,created));
        CREATE INDEX IF NOT EXISTS files ON stickers(digest);
        CREATE TABLE IF NOT EXISTS terms(
          scope TEXT NOT NULL,term TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(scope,term,digest),
          FOREIGN KEY(scope,digest) REFERENCES stickers(scope,digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS term_owner ON terms(scope,digest);
        CREATE TABLE IF NOT EXISTS sources(
          source TEXT PRIMARY KEY,scope TEXT NOT NULL,digest TEXT NOT NULL,
          FOREIGN KEY(scope,digest) REFERENCES stickers(scope,digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS by_sticker ON sources(scope,digest);
        CREATE TABLE IF NOT EXISTS usage_days(
          scope TEXT NOT NULL,digest TEXT NOT NULL,day INTEGER NOT NULL,sends INTEGER NOT NULL,
          PRIMARY KEY(scope,digest,day),
          FOREIGN KEY(scope,digest) REFERENCES stickers(scope,digest) ON DELETE CASCADE);
        CREATE INDEX IF NOT EXISTS usage_age ON usage_days(day);`);
      this.handle=db;
      return db;
    } catch(error) {db.close();throw error;}
  }

  private change(work:()=>void) {
    const db=this.db;
    db.exec('BEGIN IMMEDIATE');
    try {work();db.exec('COMMIT');}
    catch (error) {db.exec('ROLLBACK');throw error;}
  }

  private index(scope:string,digest:string,tags:string) {
    this.db.prepare('DELETE FROM terms WHERE scope=? AND digest=?').run(scope,digest);
    const insert=this.db.prepare('INSERT INTO terms VALUES(?,?,?)');
    for (const term of keywords(tags)) insert.run(scope,term,digest);
  }

  register(scope:string,image:StoredImage,tags:string,now:number,source?:string) {
    const {digest,format}=image;
    this.change(()=>{
      const added=this.db.prepare('INSERT OR IGNORE INTO stickers(scope,digest,format,tags,created) VALUES(?,?,?,?,?)')
        .run(scope,digest,format,tags,now);
      // A repeat may have saved the bytes before the caption finished.
      const enriched=!added.changes && source && tags!=='表情包' &&
        this.db.prepare("UPDATE stickers SET tags=? WHERE scope=? AND digest=? AND tags='表情包'")
          .run(tags,scope,digest).changes;
      if (added.changes || enriched) this.index(scope,digest,tags);
      if (source) {
        const seen=this.db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?)').run(source,scope,digest);
        if (seen.changes) this.db.prepare('UPDATE stickers SET seen=seen+1 WHERE scope=? AND digest=?').run(scope,digest);
      }
    });
  }

  find(scope:string,digest:string) {
    if (!this.exists) return;
    return this.db.prepare('SELECT * FROM stickers WHERE scope=? AND digest=?').get(scope,digest) as unknown as StickerRow|undefined;
  }

  list(scope:string,query:string,offset:number,now:number) {
    if (!this.exists) return [];
    const day=dayNumber(now);
    return this.db.prepare(`SELECT s.*,coalesce((SELECT sum(sends) FROM usage_days d
      WHERE d.scope=s.scope AND d.digest=s.digest AND d.day BETWEEN ? AND ?),0) AS week
      FROM (SELECT * FROM stickers WHERE scope=? AND instr(lower(tags),lower(?))>0
        ORDER BY favorite DESC,created DESC,digest LIMIT 25 OFFSET ?) s`)
      .all(day-6,day,scope,query,offset) as unknown as (StickerRow & {week:number})[];
  }

  update(scope:string,digest:string,tags:string,favorite:boolean,enabled:boolean) {
    this.change(()=>{
      if (!this.db.prepare('UPDATE stickers SET tags=?,favorite=?,enabled=? WHERE scope=? AND digest=?')
        .run(tags,Number(favorite),Number(enabled),scope,digest).changes) throw new InputError('表情包已移除。');
      this.index(scope,digest,tags);
    });
  }

  available(scope:string,now:number) {
    return this.exists && !!this.db.prepare('SELECT 1 FROM stickers WHERE scope IN (?,?) AND enabled=1 '+
      'AND coalesce(lastUsed,created)>? AND EXISTS (SELECT 1 FROM terms WHERE terms.scope=stickers.scope '+
      'AND terms.digest=stickers.digest) LIMIT 1').get(scope,'global',now-unusedMs);
  }

  matches(scope:string,mood:string,now:number) {
    const words=keywords(mood);
    if (!words.length || !this.exists) return [];
    const placeholders=words.map(()=>'?').join(',');
    return this.db.prepare(`SELECT s.*,count(*) AS score FROM terms t JOIN stickers s USING(scope,digest)
      WHERE t.scope IN (?,?) AND t.term IN (${placeholders}) AND s.enabled=1 AND coalesce(s.lastUsed,s.created)>?
      GROUP BY s.scope,s.digest ORDER BY score DESC,s.favorite DESC,min(s.seen,10) DESC,s.lastUsed LIMIT 32`)
      .all(scope,'global',...words,now-unusedMs) as unknown as (StickerRow & {score:number})[];
  }

  used(row:StickerRow,now:number) {
    this.change(()=>{
      const result=this.db.prepare('UPDATE stickers SET uses=uses+1,lastUsed=? WHERE scope=? AND digest=? AND created=?')
        .run(now,row.scope,row.digest,row.created);
      if (result.changes) this.db.prepare('INSERT INTO usage_days VALUES(?,?,?,1) '+
        'ON CONFLICT(scope,digest,day) DO UPDATE SET sends=sends+1').run(row.scope,row.digest,dayNumber(now));
    });
  }

  bySource(source:string) {
    if (!this.exists) return;
    return this.db.prepare('SELECT s.* FROM sources JOIN stickers s USING(scope,digest) WHERE source=?')
      .get(source) as unknown as StickerRow|undefined;
  }

  withdraw(source:string) {
    if (!this.exists) return;
    const row=this.db.prepare('SELECT scope,digest FROM sources WHERE source=?').get(source);
    if (!row) return;
    const {scope,digest}=row as {scope:string;digest:string};
    this.change(()=>{
      this.db.prepare('DELETE FROM sources WHERE source=?').run(source);
      this.db.prepare('UPDATE stickers SET seen=seen-1 WHERE scope=? AND digest=?').run(scope,digest);
    });
    const sticker=this.find(scope,digest);
    if (sticker && !sticker.seen) return sticker;
  }

  trimUsage(now:number) {
    if (this.exists) this.db.prepare('DELETE FROM usage_days WHERE day<?').run(dayNumber(now)-6);
  }

  expired(now:number) {
    if (!this.exists) return [];
    return this.db.prepare('SELECT * FROM stickers WHERE coalesce(lastUsed,created)<=? LIMIT 64')
      .all(now-unusedMs) as unknown as StickerRow[];
  }

  remove(row:StickerRow,unlink:()=>void) {
    this.change(()=>{
      this.db.prepare('DELETE FROM stickers WHERE scope=? AND digest=?').run(row.scope,row.digest);
      if (!this.db.prepare('SELECT 1 FROM stickers WHERE digest=?').get(row.digest)) unlink();
    });
  }
}
