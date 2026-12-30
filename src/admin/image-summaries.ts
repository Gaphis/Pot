import { randomUUID } from 'node:crypto';
import { lstatSync,readFileSync,renameSync,rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { IdleCache } from '../shared/idle-cache.js';
import { atomicText } from '../shared/storage.js';
import { recognitionVersion,stickerDecision,type Recognition } from '../harness/recognition.js';

type Summary=Recognition & {scope?:string;samples?:number;lastUsed:number};
const version=recognitionVersion();

function compatible(value:unknown) {
  if (value===version || value==='deepseek-flash/'+version) return true;
  if (typeof value!=='string' || !value.startsWith('[')) return false;
  const legacy=JSON.parse(value);
  return Array.isArray(legacy) && legacy.length===3 && legacy[0]===version;
}

// A caption can outlive the original. Never touch the mtime of a .bin file.
// Only image-only results are persisted. Chat-conditioned captions stay in RAM.
export class ImageSummaries {
  private readonly cache:IdleCache<string,Summary>;
  private readonly dirty=new Set<string>();
  private timer?:NodeJS.Timeout;
  private closed=false;
  private writing?:Promise<void>;
  private retryMs=0;

  constructor(private readonly root:string,files:string[],ttl:number,
      private readonly warning:()=>void,forget:(scope:string,digest:string)=>void) {
    this.cache=new IdleCache(ttl,(digest,row)=>{
      this.dirty.delete(digest);
      if (row.scope) forget(row.scope,digest);
      this.remove(digest);
    });
    const restored:[string,Summary][]=[];
    for (const file of files) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const digest=file.slice(0,64),path=this.path(digest);
      try {
        const info=lstatSync(path);
        if (!info.isFile()) continue;
        if (info.size>8192) { this.remove(digest); continue; }
        const data=JSON.parse(readFileSync(path,'utf8'));
        if (data?.digest!==digest || !compatible(data.version) || typeof data.summary!=='string' ||
            data.summary.length>480 || !data.summary.trim()) { this.remove(digest); continue; }
        const lastUsed=Math.min(Date.now(),Number.isSafeInteger(data.lastUsed)?data.lastUsed:Math.floor(info.mtimeMs));
        if (lastUsed+ttl<=Date.now()) { this.remove(digest); continue; }
        const scope=typeof data.scope==='string' && /^[a-f0-9]{12}$/.test(data.scope) ? data.scope:undefined;
        const samples=Number.isInteger(data.samples) && data.samples>=1 && data.samples<=5 ? data.samples:undefined;
        restored.push([digest,{summary:data.summary,scope,samples,lastUsed,sticker:stickerDecision.safeParse(data.sticker).data}]);
      } catch { this.warning(); this.remove(digest); }
    }
    for (const [id,row] of restored.sort((a,b)=>a[1].lastUsed-b[1].lastUsed)) this.cache.set(id,row,row.lastUsed);
  }

  private path(id:string) { return join(this.root,id+'.json'); }
  private remove(id:string) {
    try { rmSync(this.path(id),{force:true}); } catch { this.warning(); }
  }
  private encode(digest:string,row:Summary) { return JSON.stringify({version,digest,...row}); }
  values() { return this.cache.values(); }
  get size() { return this.cache.size; }
  setTime(ms:number) { this.cache.setTime(ms); }
  delete(id:string) { this.cache.delete(id); }
  peek(id:string) { return this.cache.peek(id); }

  get(id:string) {
    const row=this.cache.get(id);
    if (row && !this.closed && row.lastUsed!==Date.now()) {
      row.lastUsed=Date.now();
      this.dirty.add(id);
      this.schedule();
    }
    return row;
  }

  // Publish only if this row still owns the key after the asynchronous write.
  async put(id:string,value:Omit<Summary,'lastUsed'>) {
    if (this.closed || this.cache.peek(id)) return;
    const row={...value,lastUsed:Date.now()};
    this.cache.set(id,row);
    this.dirty.add(id);
    if (!this.retryMs) await this.flush();
    else this.schedule();
  }

  private async persist(id:string,row:Summary) {
    const path=this.path(id),tmp=path+'.'+randomUUID()+'.tmp';
    const stamp=row.lastUsed;
    try {
      await writeFile(tmp,this.encode(id,row),{flag:'wx',mode:0o600});
      if (!this.closed && this.cache.peek(id)===row && row.lastUsed===stamp) {
        renameSync(tmp,path);
        this.dirty.delete(id);
      }
      return true;
    } catch { return false; }
    finally { try { rmSync(tmp,{force:true}); } catch { /* The next sweep removes abandoned files. */ } }
  }

  private schedule() {
    if (this.closed || this.timer || !this.dirty.size || this.writing) return;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.flush();},this.retryMs || 1000).unref();
  }

  private async drain() {
    const ids=[...this.dirty];
    let failed=false;
    for (let i=0;i<ids.length && !this.closed;i+=4) {
      const saved=await Promise.all(ids.slice(i,i+4).map(id=>{
        const row=this.cache.peek(id);
        return row && this.dirty.has(id) ? this.persist(id,row) : true;
      }));
      if (saved.includes(false)) failed=true;
    }
    if (this.closed) return;
    if (failed && !this.retryMs) this.warning();
    this.retryMs=failed ? Math.min(60000,this.retryMs*2 || 1000) : 0;
  }

  private flush() {
    if (this.writing) return this.writing;
    clearTimeout(this.timer);
    this.timer=undefined;
    return this.writing=this.drain().finally(()=>{
      this.writing=undefined;
      this.schedule();
    });
  }

  close() {
    clearTimeout(this.timer);
    this.closed=true;
    for (const id of this.dirty) {
      const row=this.cache.peek(id);
      if (row) try { atomicText(this.path(id),this.encode(id,row)); } catch { this.warning(); }
    }
    this.dirty.clear();
    this.cache.clear();
  }
}
