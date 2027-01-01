import { piEnvironment, readPiProxy } from './network.js';
import { untilAborted } from '../../../shared/abort.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {mkdir,mkdtemp,open,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {captionFile,fingerprint,imageType,readImage} from '../../../bridge/image-file.js';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { toolCallSchema,BridgeError,webResults,webLinks,webFetchResult,webFetchTask,type WebFetchTask } from '../../../bridge/protocol.js';
import { compactGate, gateRowHint } from './gate-wire.js';
import { codexHistory, HistoryPrefixes, TruncatedCompletion } from './codex-history.js';
import type { ModelRequest, ModelResult, ModelTarget } from '../../../shared/bridge-contract.js';

import { JsonlBridge } from '../../../bridge/jsonl-bridge.js';

export class PiProvider extends JsonlBridge {
  private prefixes?: HistoryPrefixes;
  private readonly native:boolean;
  private readonly external:boolean;

  constructor(enabled: { deepseek: boolean; openai: boolean }|'pi', private readonly imageCache?: string,
      drawWorker=false, readonly proxy=readPiProxy(), private readonly environment=process.env) {
    const script = environment.POT_PI_BRIDGE || fileURLToPath(new URL('../../../bridge/bridge.js', import.meta.url));
    if (!existsSync(script)) throw new BridgeError('PI_BRIDGE_MISSING', 'Set POT_PI_BRIDGE to the local bridge.js path.');
    const args = [script];
    if (imageCache && (enabled==='pi'||enabled.deepseek)) args.push('--image-cache', imageCache);
    const env = piEnvironment(environment,proxy);
    env.POT_PI_PARALLEL = drawWorker ? '0' : '1';
    if(enabled==='pi'){
      args.push('--pi-settings');
      if(drawWorker)args.push('--draw-worker');
    } else {
      if (enabled.deepseek) args.push('--enable-deepseek');
      if (enabled.openai) args.push('--enable-openai');
      if (!enabled.openai) delete env.OPENAI_API_KEY;
      if (!enabled.deepseek) delete env.DEEPSEEK_API_KEY;
    }
    super({command:process.execPath,args:['--',...args],env},drawWorker);
    this.native=enabled==='pi';
    this.external=!!environment.POT_PI_BRIDGE;
    if(enabled!=='pi') {
      if(enabled.deepseek && env.DEEPSEEK_API_KEY?.trim()) this.enabled.add('deepseek');
      if(enabled.openai && env.OPENAI_API_KEY?.trim()) this.enabled.add('openai');
    }
  }

  // Derive capabilities here to keep the original v1 worker handshake
  // compatible with independent, older hosts and external Lite workers.
  override async selection(timeoutMs?:number) {
    const selection=await super.selection(timeoutMs);
    for (const target of [selection,...Object.values(selection.agents??{})]) {
      target.sessionCache??=target.provider==='openai-codex';
      target.tools??=true;
    }
    if (selection.agents?.stt) {
      selection.agents.stt.audioInput=true;
      selection.agents.stt.tools=false;
    }
    return selection;
  }

  protected override async handshake() {
    if (this.native) return this.selection();
    await this.hello(this.worker);
  }

  protected override async negotiate(method:string,params:object,signal:AbortSignal) {
    const worker=this.worker;
    if (method==='complete' && params &&
        (('previewEdge' in params && params.previewEdge!==undefined) || ('region' in params && params.region!==undefined) ||
          (this.external && 'connectionTimeoutMs' in params))) {
      const {capabilities}=await untilAborted(signal,()=>this.hello(worker));
      if (worker!==this.worker) throw new BridgeError('BRIDGE_EXIT','Bridge replaced during negotiation.');
      if ('connectionTimeoutMs' in params && this.external && !capabilities?.includes('connectionTimeoutMs')) {
        const {connectionTimeoutMs,...legacy}=params;
        params=legacy;
      }
      if ('region' in params && params.region && !capabilities?.includes('region'))
        throw new BridgeError('IMAGE_REGION_UNSUPPORTED','Update the external Pi bridge to inspect a region.');
      if ('previewEdge' in params && !capabilities?.includes('previewEdge')) {
        // Legacy default: read the original verified file. Never retry an
        // inference after INVALID_REQUEST or drop a requested crop.
        const {previewEdge,...legacy}=params;
        params=legacy;
      }
    }
    return params;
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
    const { signal, content, timeoutMs } = request;
    this.connectionTimeoutMs=request.connectionTimeoutMs??this.connectionTimeoutMs;
    const system=request.role==='interest' ? request.system+'\n'+gateRowHint : request.system;
    const jsonObject = !request.imageSha256 && !request.tools?.length && target.provider==='deepseek' && ['main','interest','personality','outbound'].includes(request.role) ? true : undefined;
    const parts = this.native && target.provider === 'openai-codex' ? codexHistory(request) : undefined;
    const {bridge:_,...wireTarget}=target;
    const params = { ...wireTarget, role:this.native || request.imagePlugin || request.tools?.length || request.role==='task' ? request.role : undefined,
      taskSteps:request.taskSteps,
      system: parts ? system + '\n同一会话按先后分成多段 JSON，依次合并各段 messages。前面各段仅作历史资料，只有最后一段的 triggerIds 指定本轮。linkedHistory 是额外引用的更早记录。' : system,
      jsonObject,
      webSearch:request.webSearch,tools:request.tools,
      sessionId:this.native && target.provider==='openai-codex'?request.cacheSessionId:undefined,
      imagePlugin:request.imagePlugin,previewEdge:request.previewEdge,region:request.region,
      audioPlugin:request.audioPlugin,
      audioPcm:request.audioPcm?.toString('base64'),
      imageSha256: request.imageSha256, captionId, messages: compactGate(request,parts ?? [{role:'user',content}]), timeoutMs,
      ...(!this.external || request.connectionTimeoutMs!==undefined ?
        {connectionTimeoutMs:this.connectionTimeoutMs} : {}) };
    return this.exchange('complete',params,signal,timeoutMs,(result,usage)=>{
      const compare = () => params.sessionId && !request.imageSha256 && !request.drawing &&
        (request.role==='main' || request.role==='interest')
        ? (this.prefixes ??= new HistoryPrefixes()).compare(params.sessionId, target, params.system, request.tools,
          params.messages, result.tailTools===true,request.phase)
        : undefined;
      const names=result.declaredTools;
      const declaredTools=Array.isArray(names) ? request.tools?.map(t=>t.name).filter(name=>names.includes(name)) : undefined;
      const diagnostics = () => {
        const historyPrefix=compare();
        return {usage,declaredTools,...(historyPrefix && {historyPrefix})};
      };
      if (result.stopReason === 'toolUse') {
        const call = toolCallSchema.safeParse(result.toolCall);
        if (!call.success || result.text !== undefined || !request.tools?.some(t => t.name === call.data.name))
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool frame.',usage);
        return {text:'',toolCall:call.data,...(request.role==='task' && typeof result.callId==='string' && {callId:result.callId}),...diagnostics()};
      }
      if (result.toolCall !== undefined) throw new BridgeError('PROTOCOL_ERROR','Unexpected tool frame.',usage);
      if (result.stopReason==='error' || result.stopReason==='aborted')
        throw new BridgeError('PROVIDER_ERROR','Pi returned an error.',usage);
      if (result.stopReason === 'length')
        throw new TruncatedCompletion(usage,typeof result.text==='string' && result.text.trim() ? compare() : undefined);
      if (result.stopReason!=='stop' || typeof result.text !== 'string')
        throw new BridgeError('PROTOCOL_ERROR','Invalid completion.',usage);
      const sources = request.webSearch ? webLinks.safeParse(result.sources) : undefined;
      if (sources && !sources.success) throw new BridgeError('WEB_SEARCH_RESPONSE','Invalid search links.',usage);
      return {text:result.text,...diagnostics(),samples:typeof result.samples==='number'?result.samples:undefined,
        ...(sources ? {sources:sources.data} : {})};
    },request.onProgress);
  }

  // Drawing may take minutes. Never monopolize the chat bridge or put image
  // bytes, QQ identifiers or the source conversation on its wire.
  async generate(model:string,prompt:string,original:Buffer|undefined,signal:AbortSignal,sessionId?:string){
    signal.throwIfAborted();
    if(!this.native || (original && !imageType(original)))
      throw new BridgeError('DRAW_DISABLED','Invalid Pi drawing request.');
    const root=fileURLToPath(new URL('../../../../tmp/',import.meta.url));
    await mkdir(root,{recursive:true,mode:0o700});
    const dir=await mkdtemp(join(root,'pi-draw-'));
    let worker:PiProvider|undefined;
    try {
      const imageSha256=original && fingerprint(original);
      if(original)await writeFile(join(dir,imageSha256+'.bin'),original,{flag:'wx',mode:0o600});
      signal.throwIfAborted();
      worker=new PiProvider('pi',dir,true,this.proxy,this.environment);
      const timeoutMs=300000;
      const {digest,usage}=await worker.exchange('draw',{model,prompt,imageSha256,timeoutMs,sessionId},
        signal,timeoutMs,(result,usage)=>({digest:z.string().regex(/^[a-f0-9]{64}$/).parse(result.imageSha256),usage}));
      if (signal.aborted) throw new BridgeError('CANCELLED','Cancelled by host.',usage);
      const {bytes}=await readImage(dir,digest).catch(()=>{
        throw new BridgeError('IMAGE_UNAVAILABLE','Unable to read generated image.',usage);
      });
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

}
