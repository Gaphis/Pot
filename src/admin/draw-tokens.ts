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
const drawToken=z.string().min(1).max(256).regex(/^[^\s\p{C}]+$/u);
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
      db.exec(`PRAGMA busy_timeout=2000;
        CREATE TABLE IF NOT EXISTS tokens(
          id INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL,
          scheme TEXT NOT NULL, sealed TEXT NOT NULL, created INTEGER NOT NULL,
          owner TEXT, bound INTEGER, revoked INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS active_owner ON tokens(owner) WHERE revoked IS NULL;`);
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
        if(!drawToken.safeParse(token).success || !existsSync(this.file))return false;
        // One conditional write arbitrates concurrent claims, including other
        // processes. An already bound user cannot consume somebody else's token.
        const result=this.open().prepare(`UPDATE OR IGNORE tokens SET owner=?,bound=?
          WHERE digest=? AND owner IS NULL AND revoked IS NULL`).run(owner,Date.now(),tokenKey(token));
        if(result.changes!==1)return false;
        changed();
        return true;
      }
    };
  }
}
