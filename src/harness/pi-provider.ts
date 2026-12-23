import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fingerprint,imageType,readImage} from '../bridge/image-file.js';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { agentRole,BridgeError,piSelection,piTargetFor,usageSchema,webResults } from '../bridge/protocol.js';
import type { ModelProvider, ModelRequest, ModelResult, ModelTarget } from './contracts.js';

// One serial host, one persistent Pi child. The host never imports the Pi SDK.
export class PiProvider implements ModelProvider {
  private readonly child;
  private readonly lines;
  private readonly closed;
  private sequence = 0;
  private busy = false;
  private readonly enabled = new Set<ModelTarget['provider']>();
  private readonly native:boolean;

  constructor(enabled: { deepseek: boolean; openai: boolean }|'pi', private readonly imageCache?: string,
      drawWorker=false) {
    this.native=enabled==='pi';
    const script = process.env.POT_PI_BRIDGE || fileURLToPath(new URL('../bridge/bridge.js', import.meta.url));
    if (!existsSync(script)) throw new BridgeError('PI_BRIDGE_MISSING', 'Set POT_PI_BRIDGE to the local bridge.js path.');
    const args = [script];
    if (imageCache && (enabled==='pi'||enabled.deepseek)) args.push('--image-cache', imageCache);
    const env = { ...process.env };
    delete env.ONEBOT_ACCESS_TOKEN;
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
    this.child = spawn(process.execPath, ['--', ...args], { stdio: ['pipe', 'pipe', 'inherit'], env });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    this.closed = new Promise<void>(resolve => this.child.once('close', () => resolve()));
    this.child.on('error', () => this.child.stdin.destroy());
    this.child.stdin.on('error', () => this.child.kill());
  }

  async selection() {
    const result=await this.exchange('selection',undefined,AbortSignal.timeout(12000),12000,
      data=>piSelection.parse(data));
    for(const role of agentRole.options){
      const target=piTargetFor(result,role);
      if(target.ready)this.enabled.add(target.provider);
    }
    return result;
  }

  async complete(request: ModelRequest, target: ModelTarget): Promise<ModelResult> {
    if (request.drawing) {
      if(!this.imageCache)throw new BridgeError('IMAGE_DISABLED','No image bridge configured.');
      request.signal.throwIfAborted();
      const digest=fingerprint(request.drawing);
      const path=join(this.imageCache,digest+'.bin');
      let created=false;
      try {
        await writeFile(path,request.drawing,{flag:'wx',mode:0o600});
        created=true;
      } catch(e) {if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      try {
        return await this.complete({...request,drawing:undefined,imageSha256:digest},target);
      } finally {
        if(created)await rm(path,{force:true}).catch(()=>{});
      }
    }
    const { system, signal, content, timeoutMs } = request;
    const jsonObject = !request.imageSha256 && target.provider==='deepseek' && ['main','interest'].includes(request.role) ? true : undefined;
    const params = { ...target, role:this.native?request.role:undefined,system, jsonObject,
      sessionId:this.native && target.provider==='openai-codex'?request.cacheSessionId:undefined,
      imageSha256: request.imageSha256, messages: [{ role: 'user', content }], timeoutMs };
    return this.exchange('complete',params,signal,timeoutMs,(result,usage)=>{
      if (result.stopReason !== 'stop') throw new BridgeError('INCOMPLETE', 'Model response was truncated.', usage);
      if (typeof result.text !== 'string') throw new BridgeError('PROTOCOL_ERROR','Missing text.');
      return {text:result.text,usage,samples:typeof result.samples==='number'?result.samples:undefined};
    });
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

  async listModels(provider:ModelTarget['provider'],signal:AbortSignal) {
    if (!this.enabled.has(provider)) return [];
    return this.exchange('models',{provider},signal,5000,result=>
      z.array(z.object({id:z.string().min(1).max(200)})).parse(result).map(m=>m.id));
  }

  private async exchange<T>(method:'complete'|'draw'|'search'|'models'|'selection',params:object|undefined,signal:AbortSignal,timeoutMs:number,
      decode:(result:Record<string,unknown>,usage:ModelResult['usage'])=>T):Promise<T> {
    if (this.busy) throw new BridgeError('BUSY', 'Pi is already serving a request.');
    signal.throwIfAborted();
    const id = String(++this.sequence);
    const send = (frame: object) => this.child.stdin.write(JSON.stringify(frame) + '\n');
    const cancel = () => {
      send({ id: 'cancel-' + id, method: 'cancel', params: { id } });
      if(method==='draw')setTimeout(()=>this.child.kill(),3000).unref();
    };
    // The bridge times out the SDK call. Also bound the wait for a stalled process.
    const watchdog = setTimeout(() => this.child.kill(), timeoutMs + 5000);
    this.busy = true;
    try {
      send({ id, method, params });
      signal.addEventListener('abort', cancel, { once: true });
      while (true) {
        const line = await this.lines.next();
        if (line.done) throw new BridgeError('BRIDGE_EXIT', 'Pi bridge exited.');
        const frame = JSON.parse(line.value);
        if (frame.id !== id && frame.id?.startsWith('cancel-')) continue;
        if (frame.id !== id) throw new BridgeError('PROTOCOL_ERROR', 'Unexpected bridge response.');
        const usage = usageSchema.safeParse(frame.error?.usage ?? frame.result?.usage).data;
        if (signal.aborted) throw new BridgeError('CANCELLED', 'Cancelled by host.', usage);
        if (frame.error) throw new BridgeError(frame.error.code, frame.error.message, usage);
        return decode(frame.result,usage);
      }
    } finally {
      this.busy = false;
      clearTimeout(watchdog);
      signal.removeEventListener('abort', cancel);
    }
  }

  async close() {
    this.child.stdin.end();
    await this.closed;
  }
}
