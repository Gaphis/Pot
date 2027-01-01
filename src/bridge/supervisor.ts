import { BridgeError, transportFailure, usageSchema, type TokenUsage } from '../shared/errors.js';
import { defaultConnectionTimeoutMs,maxBridgeRequests, maxFrameBytes } from '../shared/model-contract.js';
import { untilAborted } from '../shared/abort.js';
import { jsonlTransport, handshakeSchema, type Frame, type ProcessSpec } from './transport/jsonl.js';

type Worker=ReturnType<typeof jsonlTransport>;

export abstract class BridgeSupervisor<Selection> {
  protected worker:Worker;
  protected connectionTimeoutMs=defaultConnectionTimeoutMs;
  private readonly workers = new Set<Worker>();
  private warming?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private failures = 0;
  private stopped = false;
  private healthy = true;
  onHealth?: (ready: boolean, selection?: Selection) => void;
  get ready() { return this.healthy && !this.stopped; }
  private sequence = 0;

  constructor(private readonly processSpec:ProcessSpec, private readonly isolated=false) {
    this.worker = this.spawnWorker();
  }

  protected abstract handshake():Promise<Selection|undefined>;

  private spawnWorker() {
    const worker=jsonlTransport(this.processSpec);
    const {child,pending}=worker;
    this.workers.add(worker);
    child.once('close', () => this.workers.delete(worker));
    const lost = () => {
      for (const request of pending.values()) request.reject(new BridgeError('BRIDGE_EXIT','Bridge exited.'));
      pending.clear();
      if (this.worker !== worker || this.stopped || this.isolated || this.retry) return;
      if (this.healthy) {
        if (Date.now() - worker.started >= 60000) this.failures = 0;
        this.healthy = false;
        this.onHealth?.(false);
      }
      this.scheduleRestart();
    };
    child.once('close', lost);
    child.once('error', lost);
    return worker;
  }

  private scheduleRestart() {
    if (this.stopped || this.retry || this.isolated) return;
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
      const selection = await this.handshake();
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

  private rotate(worker: Worker) {
    if (worker.draining || worker !== this.worker || this.stopped || this.isolated) return;
    worker.draining = true;
    // Retiring processes finish already accepted work only. New requests wait
    // for the replacement handshake, never for unrelated inference to finish.
    const warming = this.replaceWorker();
    this.warming = warming;
    void warming.finally(() => {
      if (this.warming === warming) this.warming = undefined;
    });
  }

  // Some portable installations run a separately upgraded bridge. Share a
  // single probe per process, never a result from its predecessor.
  protected hello(worker:Worker) {
    const timeout=this.connectionTimeoutMs;
    return worker.hello ??= this.exchange('hello',undefined,AbortSignal.timeout(timeout),timeout,
      data=>handshakeSchema.parse(data)).catch(error=>{
        worker.hello=undefined;
        throw error;
      });
  }

  protected negotiate(_method:string,params:object,_signal:AbortSignal):object|Promise<object> {
    return params;
  }

  protected async exchange<T>(method:string,params:object|undefined,signal:AbortSignal,timeoutMs:number,
      decode:(result:Record<string,unknown>,usage:TokenUsage|undefined)=>T,progress?:()=>void):Promise<T> {
    const handshake = method === 'selection' || method === 'hello';
    signal.throwIfAborted();
    if (!handshake && this.warming) {
      const warming = this.warming;
      await untilAborted(signal,()=>warming);
    }
    const worker = this.worker;
    if(!handshake && params) {
      params=await this.negotiate(method,params,signal);
      if (worker!==this.worker) throw new BridgeError('BRIDGE_EXIT','Bridge replaced during negotiation.');
    }
    const {child, pending} = worker;
    if (this.stopped || (!this.healthy && method !== 'selection' && method !== 'hello') ||
        !child.stdin.writable) throw new BridgeError('BRIDGE_EXIT','Bridge unavailable.');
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
      if (!handshake && !this.isolated) this.rotate(worker);
      else worker.draining = true;
      item.reject(new BridgeError(signal.aborted ? 'CANCELLED' : 'TIMEOUT', 'Bridge deadline exceeded.'));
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
      try {
        return decode(frame.result,usage);
      } catch (error) {
        if (!usage || (error instanceof BridgeError && error.usage)) throw error;
        if (error instanceof BridgeError) throw new BridgeError(error.code,error.message,usage,error.transport);
        throw new BridgeError('PROTOCOL_ERROR','Invalid bridge result.',usage);
      }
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
