import {Providers} from './providers.js';
import {createHash} from 'node:crypto';
import {imageType} from '../bridge/image-file.js';
import {BridgeError} from '../bridge/protocol.js';
import {DrawingResults, type DrawingIssue} from './drawing-results.js';
import type {Config,Message} from './contracts.js';
import type {DrawingRequest} from './commands.js';

// Identity is shared across conversations for the same platform and bot only.
export function drawOwner({groupId,userId}:Pick<Message,'groupId'|'userId'>) {
  const [platform,bot]=groupId.split(':');
  return createHash('sha256').update(JSON.stringify(['Pot/draw/owner',platform,bot,userId])).digest('hex');
}

export interface DrawingProvider {
  available?():boolean;
  readonly supportsReference?:boolean;
  prepare?(value:string, signal:AbortSignal,withReference?:boolean):Promise<{
    size:{width:number;height:number};prompt:string;referenceMode?:DrawingRequest['referenceMode'];
  }|{error:string}>;
  generate(request:DrawingRequest,signal:AbortSignal):Promise<Buffer>;
}
export type MemoryReport={
  mode:'vram'|'all';status:'done'|'busy'|'failed';time:number;
  vramBefore?:number;vramFree?:number;ramFree?:number;rssReleased?:number;
};
export interface DrawingMemory {
  snapshot():MemoryReport|undefined;
  release(mode:MemoryReport['mode']):Promise<void>;
}
export interface DrawingProviders {
  providers?:Providers<DrawingProvider>;
  defaultId?:string;
  named?:ReadonlyMap<string,string>;
  // Compatibility for embedded hosts using the initial in-memory API.
  codex?:DrawingProvider;
  endpoints?:ReadonlyMap<string,DrawingProvider>;
  memory?:DrawingMemory;
}
type LaneName='regular'|'named';
type Job={
  request:DrawingRequest;
  active:()=>boolean;
  controller:AbortController;
  finish:(image:Buffer|undefined,signal:AbortSignal)=>Promise<void>;
  loadReference?:(signal:AbortSignal)=>Promise<Buffer|undefined>;
  acknowledged:boolean;
  provider:DrawingProvider;
};
type Lane={queue:Job[]; worker?:Promise<void>; blocked:Map<string,number>};
type Admission = {status:'unavailable'|'full'|'cooldown'} |
  {status:'accepted';waiting:number;start:()=>void;cancel:()=>void};

function lane():Lane {return {queue:[],blocked:new Map()};}

export class DrawingQueues {
  readonly results: DrawingResults;
  private readonly catalog:Providers<DrawingProvider>;
  private readonly named:ReadonlyMap<string,string>;
  private get defaultId() {return this.providers.defaultId ?? 'pi';}
  private readonly lanes:Record<LaneName,Lane>={regular:lane(),named:lane()};
  private maintenance?:Promise<void>;
  private paused = false;
  private readonly waiting = new Set<() => void>();
  constructor(private readonly limits:Config['drawing'],private readonly providers:DrawingProviders={},
      private readonly changed:()=>void=()=>{}, report?:(event:DrawingIssue)=>void) {
    this.results = new DrawingResults(report);
    this.catalog = providers.providers ?? new Providers<DrawingProvider>().register('pi',()=>providers.codex);
    this.named = providers.named ?? new Map(Array.from(providers.endpoints ?? [], ([id,service])=>{
      this.catalog.register('named.'+id,()=>service);
      return [id,'named.'+id];
    }));
  }

  pause() { this.paused = true; }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    for (const wake of this.waiting) wake();
    for (const lane of Object.values(this.lanes)) this.pump(lane);
  }

  // Keep at most one rendered result per lane. A permanent disconnect or a
  // revoked conversation aborts the wait, even if no transport returns.
  async waitForTransport(signal: AbortSignal) {
    while (this.paused && !signal.aborted) {
      await new Promise<void>(resolve => {
        const wake = () => {
          this.waiting.delete(wake);
          signal.removeEventListener('abort', wake);
          resolve();
        };
        this.waiting.add(wake);
        signal.addEventListener('abort', wake, {once: true});
      });
    }
  }

  private provider(request:DrawingRequest) {
    const key=request.model ? this.named.get(request.model) : this.defaultId;
    return key ? this.availableProvider(key) : undefined;
  }

  private availableProvider(key:string) {
    try {
      const provider=this.catalog.resolve(key);
      return provider?.available?.()===false ? undefined : provider;
    } catch { return undefined; }
  }

  get defaultAcceptsReference(){return !!this.availableProvider(this.defaultId)?.supportsReference;}

  acceptsReference(request:DrawingRequest){
    return !!this.provider(request)?.supportsReference;
  }

  get defaultModel() {
    for (const [model,id] of this.named) if (id===this.defaultId) return model;
  }
  get regularAvailable(){return !!this.availableProvider(this.defaultId);}

  async prepare(request:DrawingRequest,signal:AbortSignal,withReference=false){
    const provider=this.provider(request);
    if(provider?.prepare){
      const parsed=await provider.prepare(request.prompt,signal,withReference);
      signal.throwIfAborted();
      if('error' in parsed)return parsed;
      request={...request,size:parsed.size,prompt:parsed.prompt,
        ...(parsed.referenceMode && {referenceMode:parsed.referenceMode})};
    }
    if(!request.model)return request;
    // Collapse the run before inserting spaces so the last mark always wins.
    const prompt=request.prompt
      .replace(/[,，.。．]+/gu, run => (run.endsWith(',') || run.endsWith('，')) ? ',' : '.')
      .replace(/,\s*/gu,', ');
    return {...request,prompt};
  }

  providerIds() {
    return this.catalog.ids().filter(id=>!!this.availableProvider(id));
  }
  get endpoints(){return [...this.named.keys()];}
  get configured(){return !!(this.catalog.resolve(this.defaultId) || this.named.size);}

  snapshot() {
    const stats=(l:Lane)=>({running:!!l.worker,waiting:Math.max(0,l.queue.length-1)});
    return {regular:stats(this.lanes.regular),named:stats(this.lanes.named),
      memory:this.providers.memory && {releasing:!!this.maintenance,last:this.providers.memory.snapshot()},
      ...this.limits,configured:this.configured,endpoints:this.endpoints,codex:this.defaultId==='pi' && this.regularAvailable,regularProvider:this.regularAvailable ? this.defaultId : undefined};
  }

  releaseMemory(mode:MemoryReport['mode']) {
    const memory=this.providers.memory;
    if(!memory || this.maintenance || this.lanes.named.queue.length)return false;
    // The provider records the outcome for the console. New named jobs may
    // reserve a slot during maintenance, but cannot submit until it finishes.
    this.maintenance=memory.release(mode).catch(()=>{}).finally(()=>{
      this.maintenance=undefined;
      this.pump(this.lanes.named);
      this.changed();
    });
    this.changed();
    return true;
  }

  offer(request:DrawingRequest,active:Job['active'],finish:Job['finish'],loadReference?:Job['loadReference']):Admission {
    const provider=this.provider(request);
    if (!provider) return {status:'unavailable'};
    const lane=this.lanes[request.model?'named':'regular'];
    const now=Date.now(),owner=drawOwner(request);
    for (const [key,until] of lane.blocked) if(until<=now)lane.blocked.delete(key);
    // Slot 0 is reserved for the running job, followed by up to five waiters.
    if (lane.queue.length>=this.limits.maxWaiting+1) {
      if(lane.blocked.has(owner))return {status:'cooldown'};
      lane.blocked.set(owner,now+this.limits.cooldownSeconds*1000);
      return {status:'full'};
    }
    lane.blocked.clear();
    const job:Job={request,provider,active,finish,loadReference,controller:new AbortController(),acknowledged:false};
    const waiting=lane.queue.length;
    lane.queue.push(job);
    this.changed();
    return {status:'accepted',waiting,
      start:()=>{job.acknowledged=true;this.pump(lane);},
      cancel:()=>this.remove(lane,job)};
  }

  private remove(lane:Lane,job:Job) {
    job.controller.abort();
    const i=lane.queue.indexOf(job);
    if(i<0 || (i===0 && lane.worker))return;
    lane.queue.splice(i,1);
    lane.blocked.clear();
    this.changed();
    this.pump(lane);
  }

  private pump(lane:Lane) {
    if(this.paused || (lane===this.lanes.named && this.maintenance))return;
    const job=lane.queue[0];
    if(lane.worker || !job?.acknowledged)return;
    lane.worker=this.render(job).finally(()=>{
      lane.queue.shift();
      lane.worker=undefined;
      lane.blocked.clear();
      this.changed();
      this.pump(lane);
    });
    this.changed();
  }

  private async render(job:Job) {
    const {signal}=job.controller;
    let image:Buffer|undefined;
    let stage: DrawingIssue['stage'] = 'render';
    try {
      if (signal.aborted || !job.active())return;
      const provider=job.provider;
      if (provider.available?.()===false) throw new BridgeError('DRAW_UNAVAILABLE', 'Drawing provider unavailable.');
      if(job.loadReference){
        stage = 'reference';
        job.request.referenceImage=await job.loadReference(signal);
        if (this.paused) await this.waitForTransport(signal);
        if(signal.aborted || !job.active())return;
        if (!job.request.referenceImage) throw new BridgeError('DRAW_NO_IMAGE', 'Missing drawing reference.');
      }
      stage = 'render';
      const data=await provider.generate(job.request,signal);
      if (!Buffer.isBuffer(data) || !['image/png','image/jpeg'].includes(imageType(data)??'')) {
        throw new BridgeError('DRAW_FORMAT', 'Invalid generated image.');
      }
      image=data;
    } catch (err) {
      if (!signal.aborted) this.results.issue(job.request, stage, err);
    }
    if (this.paused) await this.waitForTransport(signal);
    if (signal.aborted) return;
    try { if(job.active())await job.finish(image,signal); }
    catch (err) {
      if (!signal.aborted && job.active()) this.results.issue(job.request, 'delivery', err, image);
    }
  }

  withdraw(group:string,id:string) {
    this.results.withdraw(group,id);
    for (const lane of Object.values(this.lanes)) {
      for (const job of [...lane.queue]) {
        if (job.request.groupId===group && job.request.messageId===id) this.remove(lane,job);
      }
    }
  }

  cancelGroups(matches:(groupId:string)=>boolean) {
    this.results.forget(matches);
    for(const lane of Object.values(this.lanes)){
      for(const job of [...lane.queue])if(matches(job.request.groupId))this.remove(lane,job);
    }
  }

  async idle() {
    while(this.maintenance || this.lanes.regular.worker || this.lanes.named.worker) {
      await Promise.all([this.maintenance,this.lanes.regular.worker,this.lanes.named.worker]);
    }
  }
}
