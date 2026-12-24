import { configureDatabase } from '../harness/sqlite.js';
import {createHash} from 'node:crypto';
import {chmodSync,existsSync,mkdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import type {DrawAccess} from '../harness/commands.js';
import type {Message} from '../harness/contracts.js';
import {idFor} from './members.js';
import {drawOwner} from '../harness/drawings.js';
import {sealForMachine} from './qq-login.js';

const fingerprint=(...parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const drawToken = z.string().min(32).max(256).regex(/^[^\s\p{C}]+$/u)
  .refine(value => new Set(value).size >= 8 && !(value + value).slice(1,-1).includes(value));
const maxFailures = 5;
const cooldown = 10 * 60_000;
const tokenKey=(token:string)=>fingerprint('Pot/draw/token',token);

export class DrawTokens {
  private db?:DatabaseSync;
  private readonly file:string;
  constructor(private readonly root:string) {
    this.file=join(root,'draw-tokens.sqlite');
  }

  private open(){
    if(this.db)return this.db;
    mkdirSync(this.root,{recursive:true,mode:0o700});
    const sqlite:typeof import('node:sqlite')=createRequire(import.meta.url)('node:sqlite');
    const db=new sqlite.DatabaseSync(this.file);
    try {
      chmodSync(this.file,0o600);
      configureDatabase(db);
      db.exec(`CREATE TABLE IF NOT EXISTS tokens(
          id INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL,
          scheme TEXT NOT NULL, sealed TEXT NOT NULL, created INTEGER NOT NULL,
          owner TEXT, bound INTEGER, revoked INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS active_owner ON tokens(owner) WHERE revoked IS NULL;
        CREATE TABLE IF NOT EXISTS claim_failures(
          owner TEXT PRIMARY KEY, failures INTEGER NOT NULL, expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS claim_expiry ON claim_failures(expires);`);
      this.db=db;
      return db;
    } catch(err) { db.close(); throw err; }
  }

  close(){this.db?.close();this.db=undefined;}

  add(input:string) {
    const token=drawToken.parse(input);
    const protectedValue=sealForMachine(Buffer.from(JSON.stringify({drawToken:token})));
    const result=this.open().prepare('INSERT OR IGNORE INTO tokens(digest,scheme,sealed,created) VALUES(?,?,?,?)')
      .run(tokenKey(token),protectedValue.scheme,protectedValue.sealed,Date.now());
    return result.changes===1;
  }

  revoke(id:number) {
    if(!existsSync(this.file))return false;
    // Keep the claimed digest so even a revoked token cannot be reassigned.
    return this.open().prepare('UPDATE tokens SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(),id).changes===1;
  }

  private claim(owner: string, token: string) {
    if (!existsSync(this.file)) return false;
    const db = this.open();
    const now = Date.now();
    // One budget per platform, bot and sender, including across restarts.
    // Failed guesses never enter the database or the console.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM claim_failures WHERE expires<=?').run(now);
      const failures = Number(db.prepare('SELECT failures FROM claim_failures WHERE owner=?').get(owner)?.failures ?? 0);
      let claimed = false;
      if (failures < maxFailures) {
        claimed = drawToken.safeParse(token).success && db.prepare(
          'UPDATE OR IGNORE tokens SET owner=?,bound=? WHERE digest=? AND owner IS NULL AND revoked IS NULL',
        ).run(owner,now,tokenKey(token)).changes === 1;
        if (claimed) db.prepare('DELETE FROM claim_failures WHERE owner=?').run(owner);
        else db.prepare('INSERT OR REPLACE INTO claim_failures(owner,failures,expires) VALUES(?,?,?)')
          .run(owner,failures+1,now+cooldown);
      }
      db.exec('COMMIT');
      return claimed;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  snapshot() {
    if(!existsSync(this.file))return {rows:[]};
    try {
      // Older databases can still contain room-specific labels. The public
      // identifier always comes from the same bot-scoped key used for auth.
      const rows=this.open().prepare(`SELECT id,substr(digest,1,12) AS fingerprint,created,owner,bound,revoked
        FROM tokens ORDER BY id DESC`).all().map(({owner,...row})=>({
          ...row,userId:typeof owner==='string'?idFor(owner):null,
        }));
      return {rows};
    } catch {return {rows:[],warning:'无法读取绘图授权记录。'};}
  }

  forUser(message:Pick<Message,'groupId'|'userId'>,changed:()=>void):DrawAccess {
    const owner=drawOwner(message);
    return {
      registered:()=>existsSync(this.file) && !!this.open().prepare(
        'SELECT 1 FROM tokens WHERE owner=? AND revoked IS NULL').get(owner),
      register:token=>{
        if (!this.claim(owner,token)) return false;
        changed();
        return true;
      }
    };
  }
}
