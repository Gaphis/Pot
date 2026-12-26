import { randomBytes } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { channelFor,type Message } from '../../shared/channel.js';
import { inputBytes,validDocument,type DocumentOption,type DocumentSegment,type DocumentSource } from '../../shared/documents.js';
import { boundedText } from '../gate-summary.js';
import { extractDocumentText } from './extract.js';

type Loader=(source:DocumentSource,signal:AbortSignal)=>Promise<Buffer>;
type Entry={
  group:string;owner:string;sourceIds:string[];expires:number;option:DocumentOption;
  original?:DocumentSource;file?:DocumentSegment;
};
const hour=3600000;
const token=()=> 'd_'+randomBytes(12).toString('hex');

export function acceptsDocuments(m:Message) {
  return !m.isSelf && !m.clipped && !m.unresolvedQuote &&
    (!m.embedded?.length || (!!m.replyToId && m.embedded.every(row=>row.kind==='quote')));
}

// Volatile and session-local. Incoming documents retain only the adapter's
// opaque download handle. Generated content never becomes a filesystem path.
export class SessionDocuments {
  private readonly entries=new Map<string,Entry>();
  private readonly grants=new WeakMap<Message,string[]>();
  private readonly deliveries=new WeakMap<DocumentSegment,Entry>();
  private timer?:NodeJS.Timeout;
  constructor(private readonly load:Loader,private readonly now=Date.now) {}

  private prune() {
    const now=this.now();
    for (const [key,item] of this.entries) if (item.expires<=now) this.entries.delete(key);
    if (!this.entries.size) { clearInterval(this.timer);this.timer=undefined; }
  }

  private add(item:Entry) {
    this.prune();
    const own=[...this.entries.values()].filter(x=>x.group===item.group && x.owner===item.owner);
    if (own.length>=12) this.entries.delete(own[0]!.option.id);
    if (this.entries.size>=256) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(item.option.id,item);
    this.timer??=setInterval(()=>this.prune(),60000).unref();
  }

  // Freeze the visible handles at arrival, so a delayed turn cannot select
  // a newer upload or a file belonging to another member.
  observe(m:Message,sources:readonly DocumentSource[]) {
    if (!acceptsDocuments(m) || channelFor(m.groupId).scopeKind==='unknown') return;
    this.prune();
    for (const source of sources.slice(0,4)) {
      const attachment=m.attachments.findIndex(a=>a.id===source.id && !a.path && !a.quoted);
      if (attachment<0 || (source.size??0)>inputBytes) continue;
      this.add({group:m.groupId,owner:m.userId,sourceIds:[m.id],original:{...source},
        option:{id:token(),format:source.format,attachment,size:source.size,generated:false},expires:this.now()+hour});
    }
    const visible=[...this.entries.values()].filter(e=>e.group===m.groupId && e.owner===m.userId &&
      (!m.replyToId || e.sourceIds.includes(m.replyToId) || e.sourceIds.includes(m.id)));
    this.grants.set(m,visible.slice(-8).map(e=>e.option.id));
  }

  options(m:Message,triggers:Message[]) {
    this.prune();
    const attached=triggers.some(t=>t.attachments.some(a=>!a.quoted && !a.path &&
      (a.kind==='file'||a.kind.startsWith('application/')||a.kind.startsWith('text/'))));
    if (triggers.at(-1)!==m || !this.grants.has(m) ||
        triggers.some(t=>t.groupId!==m.groupId || t.userId!==m.userId || !acceptsDocuments(t))) return [];
    // Only carry forward files actually attached to these turns. A later
    // quote must not hide a new upload or grant an unrelated older one.
    if (attached) {
      const ids=triggers.flatMap(t=>(this.grants.get(t)??[]).filter(id=>{
        const e=this.entries.get(id);
        return e?.original && e.sourceIds.includes(t.id);
      }));
      this.grants.set(m,[...new Set(ids)].slice(-8));
    }
    return (this.grants.get(m)??[]).flatMap(id=>{
      const e=this.entries.get(id);
      if (!e || e.group!==m.groupId || e.owner!==m.userId) return [];
      const source=triggers.findIndex(input=>e.sourceIds.includes(input.id));
      if (attached && source<0) return [];
      return [{...e.option,...(source>=0 && {source})}];
    });
  }

  private entry(m:Message,id:string) {
    const e=this.entries.get(id);
    if (!e || !this.grants.get(m)?.includes(id) || e.group!==m.groupId || e.owner!==m.userId ||
        e.expires<=this.now()) throw new BridgeError('QQ_DENIED','Document unavailable.');
    return e;
  }

  check(m:Message,id:string) {this.entry(m,id);}

  async read(m:Message,id:string,query:string|undefined,signal:AbortSignal,page?:number) {
    const item=this.entry(m,id);
    signal.throwIfAborted();
    const bytes=item.file?.data ?? await this.load(item.original!,signal);
    this.check(m,id);
    const {text,truncated}=await extractDocumentText(bytes,item.option.format,signal,page);
    this.check(m,id);
    if (!text) return {status:'no_text',truncated};
    const hit=query ? text.toLowerCase().indexOf(query.toLowerCase()) : 0;
    if (hit<0) return {status:'not_found',truncated};
    let from=Math.max(0,hit-360);
    if (from && /[\udc00-\udfff]/.test(text[from]??'')) from--;
    const excerpt=boundedText(text.slice(from),6000);
    return {status:'ok',format:item.option.format,page,excerpt,truncated:truncated || from>0 || excerpt.length<text.length};
  }

  create(m:Message,triggers:Message[],file:DocumentSegment) {
    if (!validDocument(file)) throw new BridgeError('INVALID_MAIN_SCHEMA','Invalid document.');
    const id=token();
    const dot=file.name.lastIndexOf('.');
    this.add({group:m.groupId,owner:m.userId,sourceIds:triggers.map(t=>t.id),file,expires:this.now()+hour,
      option:{id,generated:true,format:file.name.slice(dot+1) as DocumentOption['format'],
        size:file.data.length,title:file.name.slice(0,dot)}});
    this.grants.set(m,[...this.grants.get(m)??[],id]);
    this.deliveries.set(file,this.entries.get(id)!);
    return id;
  }

  discard(m:Message,id:string) {
    if (this.grants.get(m)?.includes(id) && this.entries.get(id)?.file) this.entries.delete(id);
  }

  generated(m:Message,id:string) {
    const item=this.entry(m,id),file=item.file;
    if (!file) throw new BridgeError('QQ_DENIED','Cannot forward an upload.');
    const outgoing={...file,data:Buffer.from(file.data)};
    this.deliveries.set(outgoing,item);
    return outgoing;
  }

  confirm(segment:DocumentSegment,receipt:string) {
    const item=this.deliveries.get(segment);
    if (item && item.sourceIds.length<80) item.sourceIds.push(receipt);
    this.deliveries.delete(segment);
  }

  withdraw(group:string,id:string) {
    for (const [key,item] of this.entries)
      if (item.group===group && item.sourceIds.includes(id)) this.entries.delete(key);
    this.prune();
  }

  clear(matches:(group:string)=>boolean) {
    for (const [key,item] of this.entries) if (matches(item.group)) this.entries.delete(key);
    this.prune();
  }
}
