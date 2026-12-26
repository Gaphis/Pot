import { transportFailure } from '../shared/errors.js';
import { untilAborted } from '../shared/abort.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {mkdir,mkdtemp,open,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {captionFile,fingerprint,imageType,readImage} from '../bridge/image-file.js';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { boundedJsonLines, BoundedJsonlWriter, leadingJsonId } from '../shared/bounded-jsonl.js';
import { agentRole,toolCallSchema,BridgeError,maxBridgeRequests,maxFrameBytes,piSelection,piTargetFor,usageSchema,webResults,webLinks,webFetchResult,webFetchTask,type WebFetchTask,type PiSelection } from '../bridge/protocol.js';
import { codexHistory, HistoryPrefixes } from './codex-history.js';
import type { ModelProvider, ModelRequest, ModelResult, ModelTarget } from './contracts.js';

type Frame = {id:string|null; progress?:true; result?:Record<string,unknown>; error?:{code:string;message:string;usage?:unknown;transport?:unknown}};
type Pending = { resolve:(frame:Frame)=>void; reject:(error:BridgeError)=>void; progress?:()=>void };

// One persistent Pi process. Only the dispatcher reads stdout, including
// cancellation acknowledgements, so concurrent calls cannot steal a frame.
export class PiProvider implements ModelProvider {
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private worker: ReturnType<PiProvider['spawnWorker']>;
  private readonly workers = new Set<ReturnType<PiProvider['spawnWorker']>>();
  private warming?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private stopped = false;
  private healthy = true;
  onHealth?: (ready: boolean, selection?: PiSelection) => void;
  get ready() { return this.healthy && !this.stopped; }
  private sequence = 0;
  private prefixes?: HistoryPrefixes;
  private readonly enabled = new Set<ModelTarget['provider']>();
  private readonly native:boolean;

  constructor(enabled: { deepseek: boolean; openai: boolean }|'pi', private readonly imageCache?: string,
      private readonly drawWorker=false) {
    this.native=enabled==='pi';
    const script = process.env.POT_PI_BRIDGE || fileURLToPath(new URL('../bridge/bridge.js', import.meta.url));
    if (!existsSync(script)) throw new BridgeError('PI_BRIDGE_MISSING', 'Set POT_PI_BRIDGE to the local bridge.js path.');
    const args = [script];
    if (imageCache && (enabled==='pi'||enabled.deepseek)) args.push('--image-cache', imageCache);
    const env = { ...process.env };
    delete env.ONEBOT_ACCESS_TOKEN;
    env.POT_PI_PARALLEL = drawWorker ? '0' : '1';
    if(enabled==='pi'){
      args.push('--pi-settings');
      if(drawWorker)args.push('--draw-worker');
    } else {
      if (enabled.deepseek) args.push('--enable-deepseek');
      if (enabled.openai) args.push('--enable-openai');
      if(enabled.deepseek && env.DEEPSEEK_API_KEY?.trim()) this.enabled.add('deepseek');
      if(enabled.openai && env.OPENAI_API_KEY?.trim()) this.enabled.add('openai');
      if (!enabled.openai) delete env.OPENAI_API_KEY;
      if (!enabled.deepseek) delete env.DEEPSEEK_API_KEY;
    }
    // The admin process removes provider keys from process.env after startup.
    this.args = ['--', ...args];
    this.env = env;
    this.worker = this.spawnWorker();
  }

  private spawnWorker() {
    const child = spawn(process.execPath, this.args, { stdio: ['pipe', 'pipe', 'inherit'], env: this.env });
    const input = new BoundedJsonlWriter(child.stdin,maxFrameBytes);
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const pending = new Map<string,Pending>();
    const worker = { child, input, pending, closed, started: Date.now(), draining: false };
    this.workers.add(worker);
    child.once('close', () => this.workers.delete(worker));
    let noise = 0;
    const dispatch=async()=>{
      for await (const line of boundedJsonLines(child.stdout,maxFrameBytes)) {
        let frame: Frame | undefined;
        if(line.oversized)frame={id:leadingJsonId(line.prefix)??null,
          error:{code:'TOO_LARGE',message:'Response exceeds 4 MiB.'}};
        else try { frame = JSON.parse(line.line); } catch { /* A diagnostic can precede a valid response. */ }
        if (typeof frame?.id === 'string' && frame.id.startsWith('cancel-')) continue;
        if (frame?.id === null && frame.error?.code === 'TOO_LARGE' && pending.size === 1) {
          const [entry] = pending;
          if (entry) frame.id = entry[0];
        }
        const frameId=typeof frame?.id==='string' ? frame.id : undefined;
        const request = frameId ? pending.get(frameId) : undefined;
        if (!request || !frame) {
          if (pending.size && ++noise > 16) {
            for (const item of pending.values()) item.reject(new BridgeError('PROTOCOL_ERROR','Too many unexpected bridge frames.'));
            pending.clear();
            child.kill('SIGKILL');
          }
          continue;
        }
        noise = 0;
        if (frame.progress===true && !frame.result && !frame.error) {
          request.progress?.();
          continue;
        }
        pending.delete(frameId!);
        request.resolve(frame);
      }
    };
    void dispatch().catch(()=>child.kill('SIGKILL'));
    const lost = () => {
      for (const request of pending.values()) request.reject(new BridgeError('BRIDGE_EXIT','Pi bridge exited.'));
      pending.clear();
      if (this.worker !== worker || this.stopped || this.drawWorker || this.retry) return;
      if (this.healthy) {
        if (Date.now() - worker.started >= 60000) this.failures = 0;
        this.healthy = false;
        this.onHealth?.(false);
      }
      this.scheduleRestart();
    };
    child.once('close', lost);
    child.once('error', lost);
    child.stdin.on('error', () => child.kill('SIGKILL'));
    child.stdout.once('end', () => {
      if (!this.stopped && child.exitCode === null) child.kill('SIGKILL');
    });
    return worker;
  }

  private scheduleRestart() {
    if (this.stopped || this.retry || this.drawWorker) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures++, 5));
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.stopped) void this.replaceWorker();
    }, delay);
    this.retry.unref();
  }

  private async replaceWorker() {
    let worker = this.worker;
    try {
      worker = this.worker = this.spawnWorker();
      const selection = this.native ? await this.selection() : undefined;
      if (!this.native) {
        await this.exchange('hello', undefined, AbortSignal.timeout(12000), 12000,
          data => z.object({protocolVersion:z.literal(1)}).parse(data));
      }
      if (this.stopped || worker !== this.worker || this.retry || worker.child.exitCode !== null) return;
      this.healthy = true;
      this.onHealth?.(true, selection);
    } catch {
      if (this.stopped || worker !== this.worker) return;
      // A replacement can fail its handshake. Keep the old worker's other calls alive.
      if (!worker.draining) worker.child.kill('SIGKILL');
      if (this.healthy) {
        this.healthy = false;
        this.onHealth?.(false);
      }
      this.scheduleRestart();
    }
  }

  private rotate(worker: PiProvider['worker']) {
    if (worker.draining || worker !== this.worker || this.stopped || this.drawWorker) return;
    worker.draining = true;
    // Retiring processes finish already accepted work only. New requests wait
    // for the replacement handshake, never for unrelated inference to finish.
    const warming = this.replaceWorker();
    this.warming = warming;
    void warming.finally(() => {
      if (this.warming === warming) this.warming = undefined;
    });
  }

  async selection() {
    const worker = this.worker;
    const result=await this.exchange('selection',undefined,AbortSignal.timeout(12000),12000,
      data=>piSelection.parse(data)).catch(error => {
        // An invalid startup handshake can leave a live but unusable process.
        if (!worker.pending.size && !(error instanceof BridgeError && error.code === 'BUSY')) worker.child.kill('SIGKILL');
        throw error;
      });
    this.enabled.clear();
    for(const role of agentRole.options){
      const target=piTargetFor(result,role);
      if(target.ready)this.enabled.add(target.provider);
    }
    return result;
  }

  get drawingInput() { return !!this.imageCache; }

  async complete(request: ModelRequest, target: ModelTarget): Promise<ModelResult> {
    if (!request.drawing) return this.completeFrame(request, target);
    if (!this.imageCache) throw new BridgeError('IMAGE_DISABLED','No image bridge configured.');
    request.signal.throwIfAborted();
    const digest = fingerprint(request.drawing);
    const id = randomUUID();
    // Publish only the unique reference, and only after the file has closed.
    // Never write, borrow or unlink the cache's canonical <digest>.bin.
    const path = captionFile(this.imageCache, digest, id);
    const file = await open(path, 'wx', 0o600);
    try {
      try { await file.writeFile(request.drawing, {signal: request.signal}); }
      finally { await file.close(); }
      return await this.completeFrame({...request, drawing: undefined, imageSha256: digest}, target, id);
    } finally {
      await rm(path, {force:true}).catch(() => {});
    }
  }

  private completeFrame(request: ModelRequest, target: ModelTarget, captionId?: string): Promise<ModelResult> {
    const { system, signal, content, timeoutMs } = request;
    const jsonObject = !request.imageSha256 && !request.tools?.length && target.provider==='deepseek' && ['main','interest','mention','personality','outbound'].includes(request.role) ? true : undefined;
    const parts = this.native && target.provider === 'openai-codex' ? codexHistory(request) : undefined;
    const params = { ...target, role:this.native||request.tools?.length?request.role:undefined,
      system: parts ? system + '\n同一会话按先后分成多段 JSON，依次合并各段 messages。前面各段仅作历史资料，只有最后一段的 triggerIds 指定本轮。linkedHistory 是额外引用的更早记录。' : system,
      jsonObject,
      webSearch:request.webSearch,tools:request.tools,
      sessionId:this.native && target.provider==='openai-codex'?request.cacheSessionId:undefined,
      imageSha256: request.imageSha256, captionId, messages: parts ?? [{ role: 'user', content }], timeoutMs };
    const historyPrefix = parts && params.sessionId
      ? (this.prefixes ??= new HistoryPrefixes()).compare(params.sessionId, target, params.system, request.tools, parts)
      : undefined;
    return this.exchange('complete',params,signal,timeoutMs,(result,usage)=>{
      const names=result.declaredTools;
      const declaredTools=Array.isArray(names) ? request.tools?.map(t=>t.name).filter(name=>names.includes(name)) : undefined;
      const diagnostics = {usage,declaredTools,...(historyPrefix && {historyPrefix})};
      if (result.stopReason === 'toolUse') {
        const call = toolCallSchema.safeParse(result.toolCall);
        if (!call.success || result.text !== undefined || !request.tools?.some(t => t.name === call.data.name))
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool frame.',usage);
        return {text:'',toolCall:call.data,...diagnostics};
      }
      if (result.toolCall !== undefined) throw new BridgeError('PROTOCOL_ERROR','Unexpected tool frame.');
      if (result.stopReason !== 'stop') throw new BridgeError('INCOMPLETE', 'Model response was truncated.', usage);
      if (typeof result.text !== 'string') throw new BridgeError('PROTOCOL_ERROR','Missing text.');
      const sources = request.webSearch ? webLinks.safeParse(result.sources) : undefined;
      if (sources && !sources.success) throw new BridgeError('WEB_SEARCH_RESPONSE','Invalid search links.',usage);
      return {text:result.text,...diagnostics,samples:typeof result.samples==='number'?result.samples:undefined,
        ...(sources ? {sources:sources.data} : {})};
    },request.onProgress);
  }

  // Drawing may take minutes. Never monopolize the chat bridge or put image
  // bytes, QQ identifiers or the source conversation on its wire.
  async generate(model:string,prompt:string,original:Buffer|undefined,signal:AbortSignal,sessionId?:string){
    signal.throwIfAborted();
    if(!this.native || (original && !imageType(original)))
      throw new BridgeError('DRAW_DISABLED','Invalid Pi drawing request.');
    const root=fileURLToPath(new URL('../../tmp/',import.meta.url));
    await mkdir(root,{recursive:true,mode:0o700});
    const dir=await mkdtemp(join(root,'pi-draw-'));
    let worker:PiProvider|undefined;
    try {
      const imageSha256=original && fingerprint(original);
      if(original)await writeFile(join(dir,imageSha256+'.bin'),original,{flag:'wx',mode:0o600});
      signal.throwIfAborted();
      worker=new PiProvider('pi',dir,true);
      const timeoutMs=300000;
      const {digest,usage}=await worker.exchange('draw',{model,prompt,imageSha256,timeoutMs,sessionId},
        signal,timeoutMs,(result,usage)=>({digest:z.string().regex(/^[a-f0-9]{64}$/).parse(result.imageSha256),usage}));
      signal.throwIfAborted();
      const {bytes}=await readImage(dir,digest);
      return {image:bytes,usage};
    } finally {
      await worker?.close();
      await rm(dir,{recursive:true,force:true});
    }
  }

  async search(query:string,signal:AbortSignal) {
    const timeoutMs=10000;
    return this.exchange('search',{query,timeoutMs},signal,timeoutMs,result=>webResults.parse(result.results));
  }

  async webFetch(task:WebFetchTask,signal:AbortSignal) {
    const params = webFetchTask.safeParse(task);
    if (!params.success) throw new BridgeError('WEBFETCH_BLOCKED','Invalid page request.');
    return this.exchange('webfetch',params.data,signal,(params.data.timeout ?? 15)*1000,
      result=>webFetchResult.parse(result));
  }

  async listModels(provider:ModelTarget['provider'],signal:AbortSignal) {
    if (!this.enabled.has(provider)) return [];
    return this.exchange('models',{provider},signal,5000,result=>
      z.array(z.object({id:z.string().min(1).max(200)})).parse(result).map(m=>m.id));
  }

  private async exchange<T>(method:'complete'|'draw'|'search'|'webfetch'|'models'|'selection'|'hello',params:object|undefined,signal:AbortSignal,timeoutMs:number,
      decode:(result:Record<string,unknown>,usage:ModelResult['usage'])=>T,progress?:()=>void):Promise<T> {
    const handshake = method === 'selection' || method === 'hello';
    signal.throwIfAborted();
    if (!handshake && this.warming) {
      const warming = this.warming;
      await untilAborted(signal,()=>warming);
    }
    const worker = this.worker;
    const {child, pending} = worker;
    if (this.stopped || (!this.healthy && method !== 'selection' && method !== 'hello') ||
        !child.stdin.writable) throw new BridgeError('BRIDGE_EXIT','Pi bridge unavailable.');
    const active = [...this.workers].reduce((n,w) => n + w.pending.size, 0);
    if (worker.draining || (!handshake && active >= maxBridgeRequests) || pending.size >= maxBridgeRequests) throw new BridgeError('BUSY','Bridge capacity reached.');
    signal.throwIfAborted();
    const id = String(++this.sequence);
    const line = JSON.stringify({ id, method, params });
    if (Buffer.byteLength(line) > maxFrameBytes) throw new BridgeError('TOO_LARGE', 'Request exceeds 4 MiB.');
    let cancelTimer: NodeJS.Timeout | undefined;
    const sendCancel = () => {
      if (child.stdin.writable) void worker.input.write({id:'cancel-'+id,method:'cancel',params:{id}})
        .catch(()=>child.kill('SIGKILL'));
    };
    // An unresponsive SDK call may still own a bridge slot. Retire the worker
    // after its other bounded requests settle, never replay paid work.
    const retire = () => {
      const item = pending.get(id);
      if (!item) return;
      if (!signal.aborted) sendCancel();
      if (!handshake && !this.drawWorker) this.rotate(worker);
      else worker.draining = true;
      item.reject(new BridgeError(signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Pi bridge deadline exceeded.'));
    };
    const cancel = () => {
      if (!pending.has(id)) return;
      sendCancel();
      // Allow a cooperative shutdown to report usage. A cancel acknowledgement
      // alone does not free the SDK slot, so bound the wait for its final frame.
      cancelTimer = setTimeout(retire, method === 'draw' ? 3000 : 500);
    };
    const watchdog = setTimeout(retire, timeoutMs + 5000);
    try {
      const frame = await new Promise<Frame>((resolve,reject) => {
        pending.set(id,{resolve,reject,progress});
        void worker.input.writeLine(line).catch(()=>child.kill('SIGKILL'));
        signal.addEventListener('abort', cancel, { once: true });
      });
      const usage = usageSchema.safeParse(frame.error?.usage ?? frame.result?.usage).data;
      if (signal.aborted) throw new BridgeError('CANCELLED', 'Cancelled by host.', usage);
      if (frame.error) {
        const transport=transportFailure.safeParse(frame.error.transport).data;
        throw new BridgeError(frame.error.code,frame.error.message,usage,transport);
      }
      if (!frame.result) throw new BridgeError('PROTOCOL_ERROR','Missing bridge result.');
      return decode(frame.result,usage);
    } finally {
      pending.delete(id);
      if (worker.draining && !pending.size) child.kill('SIGKILL');
      clearTimeout(cancelTimer);
      clearTimeout(watchdog);
      signal.removeEventListener('abort', cancel);
    }
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.retry);
    await Promise.all([...this.workers].map(async ({child,closed,input}) => {
      const force = setTimeout(() => child.kill('SIGKILL'), 3000);
      try {
        await Promise.race([closed,input.idle()]);
        if (child.stdin.writable) child.stdin.end();
        await closed;
      } finally { clearTimeout(force); }
    }));
  }
}
