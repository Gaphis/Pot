import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprint, gifInfo, imageLimit, imageType, readImage } from '../bridge/image-file.js';
import { BridgeError } from '../shared/errors.js';
import { maxImageBatch } from '../shared/model-contract.js';
import { mediaMaxHours } from '../shared/media.js';
import type { Detail, ImagePlan, Finding } from '../harness/image-query.js';
import type { Config, Message } from '../harness/contracts.js';
import type { Prepare } from '../harness/ports.js';
import { mediaDeadline } from '../harness/media-retention.js';
import { RecognitionContext, recognitionScope, recognitionVersion, stickerDecision, type StickerDecision, type Recognition } from '../harness/recognition.js';
import type { ModelRouter } from '../harness/models.js';
import { SingleFlight } from '../network/single-flight.js';
import { downloadImage, type QQImage } from '../plugin/qq/images.js';

type Item = { sticker?:StickerDecision; samples?: number; scope?: string; size: number; created: number; summary?: string; retryAt?: number };
type VisionModels = Pick<ModelRouter, 'ready' | 'roleReady' | 'visionCacheVersion' | 'visionSession'
  | 'describeImage' | 'inspectImage' | 'inspectAlbum'>;
export type ImageView = { path?:string; frames?: number; samples?: number; digest?: string; summary: string; reused?: boolean };

async function atomic(path: string, data: Buffer | string) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, data, {flag:'wx',mode:0o600});
    await rename(tmp, path);
  } finally {
    await rm(tmp, {force:true});
  }
}

// Original bytes and completed descriptions are content-addressed. Recognition history
// is partitioned by conversation. No raw QQ identifiers or signed URLs go to disk.
export class ImageCache {
  onOriginal?: (message: Message, assetId: string, digest: string) => void;
  private readonly items = new Map<string, Item>();
  private readonly leftovers = new Map<string,number>();
  private readonly contexts = new Map<string, RecognitionContext>();
  private readonly pending = new Map<string, SingleFlight<string, string>>();
  // Keys are the scoped, normalized messages held by the bounded message store.
  private readonly bindings = new WeakMap<Message,Map<string,string>>();
  private readonly originals = new WeakMap<Message, SingleFlight<string, Buffer>>();
  private readonly writes = new Map<string,Promise<Item>>();
  private readonly details = new Map<string, {digests:string[]; results:Finding[]}>();
  private readonly counters = { recognized:0, reused:0, failed:0, detailCalls:0, detailHits:0, detailFailures:0 };
  private bytes = 0;
  private warning = '';
  private cleanup?: NodeJS.Timeout;
  private cleanupAt = Infinity;
  private closed = false;
  private readonly lifetime: number;
  private version:string;
  private revision = 0;

  constructor(private readonly root: string, private readonly limits: Config['imageCache'],
      private readonly models: VisionModels, private readonly download = downloadImage) {
    this.lifetime = Math.min(limits.hours, mediaMaxHours) * 3600000;
    this.version=models.visionCacheVersion ?? recognitionVersion();
    mkdirSync(root, {recursive:true,mode:0o700});
    if (!lstatSync(root).isDirectory()) throw new Error('Invalid image cache.');
    for (const file of readdirSync(root)) {
      // Only remove cache-owned orphan metadata or abandoned atomic writes.
      if (/^[a-f0-9]{64}\.(?:bin|json)(?:\.[a-f0-9-]{36}\.tmp)?$/.test(file) &&
          (file.endsWith('.tmp') || (file.endsWith('.json') && !existsSync(join(root,file.slice(0,64)+'.bin'))))) {
        const path = join(root,file);
        const stat = lstatSync(path);
        if (stat.isFile()) this.leftovers.set(file,Math.min(Date.now(),stat.mtimeMs) + this.lifetime);
        continue;
      }
      if (!/^[a-f0-9]{64}\.bin$/.test(file)) continue;
      const digest = file.slice(0,64);
      const st = lstatSync(join(root,file));
      if (!st.isFile()) continue;
      const item: Item = { size:st.size, created:Math.min(st.mtimeMs,Date.now()) };
      const meta = join(root,digest+'.json');
      if (existsSync(meta)) {
        try {
          const info = lstatSync(meta);
          if (info.isFile() && info.size <= 8192) {
            const data = JSON.parse(readFileSync(meta,'utf8'));
            if (data.version === this.version && data.digest === digest && typeof data.summary === 'string' &&
                data.summary.length <= 480 && data.summary.trim()) {
              item.summary = data.summary;
              item.sticker = stickerDecision.safeParse(data.sticker).data;
              if (Number.isInteger(data.samples) && data.samples >= 1 && data.samples <= 5) item.samples = data.samples;
              if (typeof data.scope === 'string' && /^[a-f0-9]{12}$/.test(data.scope)) item.scope = data.scope;
            }
          }
        } catch { this.warning = '部分图片摘要不可用。'; }
      }
      this.items.set(digest,item);
      this.bytes += item.size;
    }
    this.prune();
    for (const [digest,item] of [...this.items].sort((a,b) => a[1].created - b[1].created)) {
      if (item.scope && item.summary) {
        this.context(item.scope).remember('image',digest,item.summary);
      }
    }
  }

  private schedule(at: number) {
    if (this.closed || this.cleanupAt <= at) return;
    clearTimeout(this.cleanup);
    this.cleanupAt = at;
    this.cleanup = setTimeout(() => {
      this.cleanupAt = Infinity;
      try { this.prune(); }
      catch {
        this.warning = '图片缓存清理失败，请检查本机存储。';
        this.schedule(Date.now()+60000);
      }
    }, Math.max(1, Math.ceil(at - Date.now()))).unref();
  }

  private context(scope: string) {
    let context = this.contexts.get(scope);
    if (!context) {
      context = new RecognitionContext(this.models.visionSession?.(scope));
      this.contexts.set(scope,context);
    }
    return context;
  }

  // Model changes invalidate derived data, never originals or their message bindings.
  private refreshVersion() {
    const version = this.models.visionCacheVersion ?? recognitionVersion();
    if (version !== this.version) {
      this.version = version;
      ++this.revision;
      this.details.clear();
      this.contexts.clear();
      this.pending.clear();
      for (const item of this.items.values()) {
        delete item.scope;
        delete item.summary;
        delete item.sticker;
        delete item.samples;
        delete item.retryAt;
      }
    }
    return this.revision;
  }

  close() { this.closed = true; clearTimeout(this.cleanup); }

  snapshot() {
    return { ...this.counters, files:this.items.size, bytes:this.bytes, hours:this.lifetime / 3600000, warning:this.warning,
      contexts:Array.from(this.contexts, ([label,context]) => ({ label,...context.stats() })) };
  }

  private prune(incoming = 0) {
    const oldest = Date.now() - this.lifetime;
    const max = this.limits.maxMiB * 1024 * 1024;
    for (const [file,until] of this.leftovers) {
      if (Date.now() < until) {
        this.schedule(until);
        continue;
      }
      const path = join(this.root,file);
      if (!file.endsWith('.json') || !existsSync(join(this.root,file.slice(0,64)+'.bin'))) {
        if (existsSync(path) && lstatSync(path).isFile()) rmSync(path,{force:true});
      }
      this.leftovers.delete(file);
    }
    for (const [digest, item] of [...this.items].sort((a,b) => a[1].created - b[1].created)) {
      if (item.created > oldest && (this.pending.has(digest) ||
          (item.size <= imageLimit && this.bytes + incoming <= max &&
           this.items.size + Number(incoming > 0) <= this.limits.maxFiles))) {
        this.schedule(item.created + this.lifetime);
        continue;
      }
      this.pending.delete(digest);
      rmSync(join(this.root,digest+'.json'),{force:true});
      rmSync(join(this.root,digest+'.bin'),{force:true});
      this.items.delete(digest);
      for(const [key,v] of this.details) if(v.digests.includes(digest))this.details.delete(key);
      for (const [scope,ctx] of this.contexts) {
        ctx.forget('image',digest);
        if (ctx.stats().records === 0) this.contexts.delete(scope);
      }
      this.bytes -= item.size;
    }
    if (this.bytes + incoming > max || this.items.size + Number(incoming > 0) > this.limits.maxFiles) {
      throw new Error('Cache is full.');
    }
  }

  async read(digest: string) {
    this.prune();
    if (!this.items.has(digest)) throw new Error('Expired image.');
    return readImage(this.root, digest);
  }

  private async store(bytes:Buffer,digest:string) {
    const existing = this.writes.get(digest);
    if (existing) return existing;
    const write = this.storeOnce(bytes, digest);
    this.writes.set(digest, write);
    try { return await write; } finally { this.writes.delete(digest); }
  }

  private async storeOnce(bytes:Buffer,digest:string) {
    if (this.cleanupAt <= Date.now()) this.prune();
    let item = this.items.get(digest);
    if (!item || !existsSync(join(this.root,digest+'.bin'))) {
      if (item) { this.items.delete(digest); this.bytes -= item.size; }
      this.prune(bytes.length);
      await atomic(join(this.root,digest+'.bin'),bytes);
      item = { size:bytes.length, created:Date.now() };
      this.items.set(digest,item);
      this.bytes += bytes.length;
      this.schedule(item.created + this.lifetime);
    }
    return item;
  }

  // Outgoing drawings and newly quoted originals need bytes, not a vision call.
  // An archive link never renews the lifetime of the original. Keep gaps in an
  // album so the second image cannot accidentally become the first.
  archivedImages(source: Message, digests: (string | undefined)[]) {
    this.prune();
    const files = new Map<string, string>();
    const attachments = digests.map((digest, index) => {
      const id = 'quote-' + index;
      if (digest && this.items.has(digest)) files.set(id, digest);
      return {id, kind: 'image'};
    });
    if (!files.size) return;
    const message = {...source, id:'archive-' + source.id, text:'', attachments};
    this.bindings.set(message, files);
    return message;
  }

  async rememberDrawing(bytes:Buffer) {
    if(!imageType(bytes))throw new Error('Invalid drawing');
    const digest=fingerprint(bytes);
    await this.store(bytes,digest);
    return digest;
  }

  private cachedSummary(groupId: string, digest: string) {
    this.refreshVersion();
    const item = this.items.get(digest);
    if (!item || item.created <= Date.now() - this.lifetime) return;
    return this.contexts.get(recognitionScope(groupId))?.recall('image', digest) ?? item.summary;
  }

  cachedSticker(groupId:string, bytes:Buffer):Recognition|undefined {
    const digest=fingerprint(bytes);
    const summary=this.cachedSummary(groupId,digest);
    const item=this.items.get(digest);
    if (summary && item?.sticker && item.summary===summary) return {summary,sticker:item.sticker};
  }

  cachedDrawing(groupId: string, bytes: Buffer) {
    return this.cachedSummary(groupId, fingerprint(bytes));
  }

  // The caption model has seen the request. Keep its visual summary scoped to
  // this room, separate from globally reusable image-only vision results.
  async bindDrawing(message: Message, bytes: Buffer): Promise<Prepare | undefined> {
    const asset = message.attachments[0];
    if (!asset || !message.isSelf) return;
    try {
      this.refreshVersion();
      const digest = await this.rememberDrawing(bytes);
      this.bindings.set(message, new Map([[asset.id, digest]]));
      if (asset.description) {
        this.context(recognitionScope(message.groupId)).remember('image', digest, asset.description);
        return;
      }
      // No visual result from Main. Defer to the ordinary recognition queue
      // without keeping the full image alive or delaying delivery.
      return async (current, signal) => {
        signal.throwIfAborted();
        const cached = this.cachedSummary(current.groupId, digest);
        if (cached) {
          asset.description = cached;
          return;
        }
        if (this.models.roleReady?.('vision') === false) return;
        const { bytes } = await this.read(digest);
        signal.throwIfAborted();
        const summary = await this.sharedRecognition(current.groupId, bytes, digest, signal);
        signal.throwIfAborted();
        asset.description = summary;
      };
    } catch {
      this.warning = '成图缓存失败，已发送的配文和摘要仍保留在会话中。';
    }
  }

  async original(message:Message,id:string,sources:QQImage[]|undefined,signal:AbortSignal) {
    signal.throwIfAborted();
    mediaDeadline(message);
    if(!message.attachments.some(a=>a.id===id))return;
    const digest=this.bindings.get(message)?.get(id);
    if (digest) {
      const {bytes} = await this.read(digest);
      signal.throwIfAborted();
      return bytes;
    }
    let loading = this.originals.get(message);
    if (loading?.has(id)) return loading.run(id, signal);
    const source = sources?.find(s => s.id === id);
    if (!source) return;
    if (!loading) this.originals.set(message, loading = new SingleFlight());
    return loading.run(id, signal, async shared => {
      const bytes = await this.download(source, shared);
      shared.throwIfAborted();
      const key = await this.rememberDrawing(bytes);
      shared.throwIfAborted();
      let files = this.bindings.get(message);
      if (!files) this.bindings.set(message, files = new Map());
      files.set(id, key);
      this.onOriginal?.(message, id, key);
      return bytes;
    });
  }

  // Share in-flight work only inside a conversation, never its cancellation across rooms.
  private async sharedRecognition(
    groupId: string, bytes: Buffer, digest: string, signal: AbortSignal, group?: string,
  ) {
    this.refreshVersion();
    let pending = this.pending.get(digest);
    if (!pending) this.pending.set(digest, pending = new SingleFlight());
    try {
      return await pending.run(groupId, signal, shared =>
        this.recognize(bytes, digest, shared, recognitionScope(groupId), group));
    } finally {
      if (!pending.size && this.pending.get(digest) === pending) this.pending.delete(digest);
    }
  }

  private async recognize(bytes: Buffer, digest: string, signal: AbortSignal, scope: string, group?: string) {
    const item=await this.store(bytes,digest);
    signal.throwIfAborted();
    const revision = this.refreshVersion();
    const context = this.context(scope);
    const cached = context.recall('image',digest) ?? item.summary;
    if (cached) return cached;
    if (item.retryAt && item.retryAt > Date.now()) throw new Error('Image cooldown.');
    try {
      const result = await this.models.describeImage(digest,signal,group,context);
      const samples = result.samples;
      const summary = (samples === 1 && (gifInfo(bytes)?.frames ?? 0) > 1
        ? '〔动图仅识别静态画面〕' + result.summary : result.summary).slice(0,480);
      signal.throwIfAborted();
      if (revision !== this.refreshVersion() || item !== this.items.get(digest) ||
          item.created <= Date.now() - this.lifetime) throw new Error('Recognition expired.');
      context.remember('image',digest,summary);
      item.samples = samples;
      item.scope = scope;
      item.summary = summary;
      item.sticker = result.sticker;
      this.counters.recognized++;
      try { await atomic(join(this.root,digest+'.json'), JSON.stringify({version:this.version,digest,summary,scope,samples,sticker:item.sticker})); }
      catch { this.warning = '图片摘要无法写入，本次运行仍可复用。'; }
      if (!this.items.has(digest)) await rm(join(this.root,digest+'.json'),{force:true});
      if (this.items.get(digest) !== item || item.created <= Date.now() - this.lifetime)
        throw new Error('Recognition expired.');
      return summary;
    } catch (err) {
      if (!signal.aborted && revision === this.refreshVersion()) item.retryAt = Date.now() + 300000;
      throw err;
    }
  }

  async detail(current:Message, plan:Extract<ImagePlan,{action:'inspect'}>,signal:AbortSignal,
      report:(via:'cache'|'model',count:number)=>void):Promise<Detail> {
    const revision = this.refreshVersion();
    const missing:Finding={status:'missing',basis:'无法在当前会话定位原图，请重新引用或发送图片。'};
    const {message,query,selected}=plan;
    mediaDeadline(message);
    if (message.groupId!==current.groupId || !selected.length ||
        selected.some(({asset})=>!message.attachments.includes(asset))) return missing;
    if (selected.length > maxImageBatch) return {status:'unavailable',basis:'请求图片过多。'};
    const candidates=selected.map(({asset,index})=>({
      asset,index,digest:this.bindings.get(message)?.get(asset.id),
    }));
    this.prune();
    // Keep source positions even for duplicate or unavailable originals. Only the
    // ordered list of distinct available files is sent to the recognition model.
    const digests = [...new Set(candidates.flatMap(({digest}) =>
      digest && this.items.has(digest) && existsSync(join(this.root,digest+'.bin')) ? [digest] : []))];
    if(!digests.length)return missing;
    if (digests.reduce((n,d) => n + this.items.get(d)!.size, 0) > imageLimit) {
      return {status:'unavailable',basis:'原图合计超过 32 MiB，请指定编号或分组发送。'};
    }
    const key=createHash('sha256').update(JSON.stringify(['detail-v2',current.groupId,digests,
      query.question,query.position,query.intent,selected.map(({index,asset})=>[index,asset.path])])).digest('hex');
    try {
      signal.throwIfAborted();
      let results = this.details.get(key)?.results;
      if (results) {
        this.counters.detailHits++;
        report('cache',digests.length);
      } else {
        this.counters.detailCalls++;
        report('model',digests.length);
        const scope=recognitionScope(current.groupId);
        results = digests.length === 1
          ? [await this.models.inspectImage(digests[0]!,query,signal,scope)]
          : await this.models.inspectAlbum(digests,query,signal,scope);
        signal.throwIfAborted();
        if (revision !== this.refreshVersion() ||
            digests.some(d => (this.items.get(d)?.created ?? -Infinity) <= Date.now() - this.lifetime))
          throw new Error('Recognition expired.');
        this.details.set(key,{digests,results});
        if(this.details.size>256)this.details.delete(this.details.keys().next().value!);
      }
      const items = candidates.map(({asset,digest,index}) => {
        const finding = digest ? results[digests.indexOf(digest)] : undefined;
        return {...(finding ?? missing), path:asset.path, index};
      });
      if(items.length === 1) return items[0]!;
      return {status:'album',basis:'按原消息图片顺序逐张核对。',items};
    } catch(err) {
      signal.throwIfAborted();
      this.counters.detailFailures++;
      if(!this.models.ready)throw err;
      return {status:'unavailable',basis:'原图补查失败，不能确认具体细节。'};
    }
  }

  async enrich(message: Message, sources: QQImage[], signal: AbortSignal, group: string | undefined,
      report: (view: ImageView) => void, recognized?:(bytes:Buffer,result:Recognition)=>void) {
    mediaDeadline(message);
    // Different groups can run concurrently after permission checks and deduplication.
    for (const source of sources) {
      signal.throwIfAborted();
      const asset = message.attachments.find(a => a.id === source.id);
      if (!asset) continue;
      let digest: string | undefined;
      try {
        const bytes = await this.original(message, source.id, [source], signal);
        signal.throwIfAborted();
        if (!bytes) throw new Error('Image unavailable.');
        const type = imageType(bytes);
        if (!type) throw new Error('Unsupported image.');
        asset.kind = type;
        digest = fingerprint(bytes);
        this.prune();
        const frames = type === 'image/gif' ? gifInfo(bytes)?.frames : undefined;
        const old = this.items.get(digest);
        // Only the old single-frame GIF descriptions need a one-time upgrade.
        if (frames && frames > 1 && old?.summary && !old.samples) {
          if (old.scope) this.contexts.get(old.scope)?.forget('image',digest);
          old.summary = undefined;
          old.sticker = undefined;
        }
        const cached = this.cachedSummary(message.groupId, digest);
        const reused = !!cached || !!this.pending.get(digest)?.has(message.groupId);
        if (!reused && this.models.roleReady?.('vision') === false) {
          report({digest,summary:'原图已缓存，识别模型未就绪。',frames,path:asset.path});
          continue;
        }
        const summary = cached ?? await this.sharedRecognition(message.groupId, bytes, digest, signal, group);
        signal.throwIfAborted();
        asset.description = summary;
        if (reused) this.counters.reused++;
        const item=this.items.get(digest);
        if (item?.sticker && item.summary===summary) recognized?.(bytes,{summary,sticker:item.sticker});
        report({digest,summary,reused,frames,samples:this.items.get(digest)?.samples,...(asset.path && {path:asset.path})});
      } catch (err) {
        signal.throwIfAborted();
        this.counters.failed++;
        const code = err instanceof BridgeError ? err.code : undefined;
        report({digest:digest && this.items.has(digest) ? digest : undefined, path:asset.path,
          summary:code ? '识别失败 · ' + code : '图片不可用，已跳过识别。'});
        if (!this.models.ready) throw err;
      }
    }
  }
}
