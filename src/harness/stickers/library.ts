import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import type { Message, StickerProvider, StickerChoice } from '../contracts.js';
import { hash, sourceKey } from '../../shared/storage.js';
import { fingerprint } from '../../shared/media.js';
import { isGroup } from '../../shared/channel.js';
import { StickerFiles, normalizeSticker, forDelivery, type StoredImage } from './files.js';
import { StickerIndex, unusedMs, type StickerRow } from './index-store.js';
import { learnable } from './matching.js';

export class StickerLibrary implements StickerProvider {
  private readonly files:StickerFiles;
  private readonly index:StickerIndex;
  private readonly pending=new Map<string,Promise<StoredImage>>();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly cancelled=new Set<string>();
  private readonly recent=new Map<string,{at:number;ids:string[]}>();
  private timer?:NodeJS.Timeout;
  private cleaning?:Promise<void>;
  private closed=false;
  private warned=false;
  revision=0;

  constructor(root:string,private readonly changed:()=>void,private readonly warning:()=>void,
      private readonly cooldownMs=60000,private readonly now=Date.now) {
    this.files=new StickerFiles(join(root,'stickers'));
    this.index=new StickerIndex(join(root,'stickers.sqlite'));
  }

  private notify() {this.revision++;this.changed();}
  private warn() {if (!this.warned) this.warning();this.warned=true;}

  start() {
    const sweep=()=>{
      if (this.closed || this.cleaning) return;
      this.cleaning=this.prune().catch(()=>this.warn()).finally(()=>{this.cleaning=undefined;});
    };
    sweep();
    this.timer=setInterval(sweep,3600000).unref();
  }

  async prune() {
    if (!this.closed) this.index.trimUsage(this.now());
    while (!this.closed) {
      const rows=this.index.expired(this.now());
      for (const row of rows) this.remove(row);
      if (rows.length<64) return;
      await yieldTurn();
    }
  }

  async idle() { await Promise.all([...this.jobs.values(),this.cleaning]); }

  async close() {
    clearInterval(this.timer);
    await this.idle();
    this.closed=true;
    this.index.close();
  }

  private normalize(bytes:Buffer) {
    const key=fingerprint(bytes);
    const current=this.pending.get(key);
    if (current) return current;
    const job=normalizeSticker(bytes).finally(()=>this.pending.delete(key));
    this.pending.set(key,job);
    return job;
  }

  // Auto-collected images never gain a global grant, even on a hash hit.
  learn(message:Message,bytes:Buffer,description:string,allowed:()=>boolean) {
    const {groupId,id,attachments}=message;
    if (this.closed || !isGroup(groupId) || message.isSelf || message.embedded?.length ||
        message.replyToId || message.unresolvedQuote || message.clipped || attachments.length!==1 ||
        attachments[0]?.quoted || attachments[0]?.path || !learnable(description,!!message.sticker) || !allowed()) return;
    const source=sourceKey(groupId,id);
    if (this.jobs.has(source) || this.jobs.size>=8) return;
    const valid=()=>!this.closed && !this.cancelled.has(source) && allowed();
    const tags=description.trim().slice(0,240) || '表情包';
    const job=this.save(hash(groupId),bytes,tags,valid,source).catch(()=>this.warn())
      .finally(()=>{this.jobs.delete(source);this.cancelled.delete(source);});
    this.jobs.set(source,job);
  }

  private async save(scope:string,bytes:Buffer,tags:string,allowed:()=>boolean,source?:string) {
    const image=await this.normalize(bytes);
    if (!allowed()) return;
    await this.files.publish(image,allowed,()=>{
      this.index.register(scope,image,tags,this.now(),source);
      this.notify();
    });
  }

  upload(bytes:Buffer,tags:string) {
    return this.save('global',bytes,tags,()=>!this.closed);
  }

  withdraw(group:string,id:string) {
    const source=sourceKey(group,id);
    if (this.jobs.has(source)) this.cancelled.add(source);
    try {
      const row=this.index.withdraw(source);
      if (row) this.remove(row);
    } catch {this.warn();}
  }

  private remove(row:StickerRow) {
    this.index.remove(row,()=>this.files.remove(row.digest,row.format));
    this.notify();
  }

  delete(scope:string,digest:string) {
    const row=this.index.find(scope,digest);
    if (row) this.remove(row);
  }

  update(scope:string,digest:string,tags:string,favorite:boolean,enabled:boolean) {
    this.index.update(scope,digest,tags,favorite,enabled);
    this.notify();
  }

  list(scope:string,query='',offset=0) {
    const rows=this.index.list(scope,query,offset,this.now());
    return {items:rows.slice(0,24).map(row=>({
      ...row,expires:(row.lastUsed ?? row.created)+unusedMs,
    })),more:rows.length>24};
  }

  async preview(scope:string,digest:string) {
    const row=this.index.find(scope,digest);
    if (!row) return;
    const image=await this.files.read(row.digest,row.format);
    if (this.index.find(scope,digest)) return {mime:'image/'+image.format,bytes:image.data};
  }

  private used(scope:string,row:StickerRow) {
    const at=this.now();
    const history=this.recent.get(scope)?.ids ?? [];
    this.recent.set(scope,{at,ids:[row.digest,...history].slice(0,3)});
    this.index.used(row,at);
    this.notify();
  }

  repeated(group:string,id:string) {
    const source=sourceKey(group,id);
    const record=()=>{
      if (this.closed) return;
      try {
        const row=this.index.bySource(source);
        if (row && row.scope===hash(group)) this.used(row.scope,row);
      } catch {this.warn();}
    };
    // A successful repeat can precede background normalization. Do not hold
    // up the chat queue or count unrelated photos as sticker activity.
    const pending=this.jobs.get(source);
    if (pending) void pending.then(record);
    else record();
  }

  available(group:string) {
    if (this.closed) return false;
    const scope=hash(group),now=this.now(),last=this.recent.get(scope);
    if (last && now-last.at<this.cooldownMs) return false;
    try {return this.index.available(scope,now);}
    catch {this.warn();return false;}
  }

  async pick(group:string,mood:string,signal:AbortSignal):Promise<StickerChoice|undefined> {
    signal.throwIfAborted();
    if (!this.available(group)) return;
    const scope=hash(group);
    const history=this.recent.get(scope)?.ids ?? [];
    const candidates=this.index.matches(scope,mood,this.now()).map(row=>{
      const hot=1+Math.min(10,row.seen)*0.08;
      const weight=row.score*hot*(row.favorite ? 2 : 1)*(row.scope===scope ? 1.3 : 1);
      return {row,priority:(history.includes(row.digest) ? 0.1 : 1)*weight*(1+Math.random())};
    }).sort((a,b)=>b.priority-a.priority);
    for (const {row} of candidates.slice(0,4)) {
      const valid=()=>{
        if (!this.available(group)) return false;
        const current=this.index.find(row.scope,row.digest);
        return !!current?.enabled && current.created===row.created && current.tags===row.tags &&
          (current.lastUsed ?? current.created)>this.now()-unusedMs;
      };
      try {
        const data=await forDelivery(await this.files.read(row.digest,row.format));
        signal.throwIfAborted();
        if (!valid()) continue;
        let sent=false;
        return {
          data,digest:row.digest,description:row.tags,valid,
          delivered:()=>{
            if (sent) return;
            sent=true;
            try {this.used(scope,row);} catch {this.warn();}
          },
        };
      } catch {signal.throwIfAborted();this.warn();}
    }
  }
}
