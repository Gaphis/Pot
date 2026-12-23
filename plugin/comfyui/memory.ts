import {stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import type {DrawingMemory,MemoryReport} from '../../harness/drawings.js';
import type {Profile,Settings} from './workflow.js';

export type Call=(path:string,signal:AbortSignal,body?:object,timeout?:number)=>Promise<Buffer>;
const queue=z.object({queue_running:z.array(z.unknown()),queue_pending:z.array(z.unknown())});
const bytes=z.number().nonnegative();
const stats=z.object({system:z.object({ram_free:bytes}),devices:z.array(z.object({
  torch_vram_total:bytes,vram_free:bytes,
})).min(1)});
const confirmation=z.object({completed:z.literal(true),cache_cleared:z.boolean().optional(),
  memory:z.object({rss_released:bytes.optional()}).optional()});

// Shared by all models on the single serial ComfyUI lane. Keep no foreign
// workflow, prompt text or paths in the admin state.
export class ComfyMemory implements DrawingMemory {
  private model?:string;
  private clearedThrough?:string;
  private needsReset=false;
  private report?:MemoryReport;
  constructor(private readonly config:Settings,readonly call:Call) {}

  snapshot(){return this.report;}

  private async identity(model:Profile) {
    const dir=this.config.modelsDir;
    if(!dir)return model.unet;
    const root=dir.startsWith('~/')?join(homedir(),dir.slice(2)):dir;
    const path=join(root,'diffusion_models',model.unet);
    try {
      const file=await stat(path,{bigint:true});
      return JSON.stringify([path,String(file.size),String(file.mtimeNs)]);
    } catch {
      // ComfyUI may also resolve this name from an extra model directory.
      return model.unet;
    }
  }

  private async idle(signal:AbortSignal) {
    const q=queue.parse(JSON.parse((await this.call('/queue',signal)).toString()));
    return !q.queue_running.length && !q.queue_pending.length;
  }

  private async latest(signal:AbortSignal) {
    const entries=JSON.parse((await this.call('/history?max_items=1',signal)).toString());
    const id=Object.keys(entries)[0];
    if(!id)return {id:'',unet:undefined};
    const entry=entries[id];
    const graph:Record<string,{class_type?:string;inputs?:{unet_name?:string}}>=entry?.prompt?.[2]??{};
    const loaders=Object.values(graph).filter(node=>node?.class_type==='UNETLoader');
    const unet=entry?.status?.status_str==='success' && loaders.length===1 ? loaders[0]?.inputs?.unet_name : undefined;
    return {id,unet};
  }

  private async measure(signal:AbortSignal) {
    const s=stats.parse(JSON.parse((await this.call('/system_stats',signal)).toString()));
    return {reserved:s.devices.reduce((n,d)=>n+d.torch_vram_total,0),
      vramFree:s.devices.reduce((n,d)=>n+d.vram_free,0),ramFree:s.system.ram_free};
  }

  async release(mode:'vram'|'all',signal=AbortSignal.timeout(180000)) {
    const full=mode==='all';
    this.report=undefined;
    const checkIdle=async()=>{
      if(await this.idle(signal))return;
      this.report={mode,status:'busy',time:Date.now()};
      throw new Error('ComfyUI busy');
    };
    try {
      await checkIdle();
      const previous=full?await this.latest(signal):undefined;
      const before=await this.measure(signal);
      await checkIdle();
      // Until the server confirms cleanup a subsequent draw must not assume
      // either model is safe to reuse. Never retry a failed release by drawing.
      const dirty=this.needsReset;
      this.needsReset=true;
      const data=await this.call('/free',signal,{unload_models:true,free_memory:full,wait:true},70000);
      const result=confirmation.parse(JSON.parse(data.toString()));
      if(full&&!result.cache_cleared)throw new Error('Unconfirmed cache release');
      const wait=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
      for(;;){
        const after=await this.measure(wait);
        await checkIdle();
        if(after.reserved<=256*1024*1024){
          if(previous){
            if((await this.latest(wait)).id!==previous.id)throw new Error('ComfyUI history changed during release');
            this.model=undefined;
            this.clearedThrough=previous.id;
          }
          this.needsReset=!full&&dirty;
          this.report={mode,status:'done',time:Date.now(),vramBefore:before.vramFree,vramFree:after.vramFree,
            ramFree:after.ramFree,rssReleased:result.memory?.rss_released};
          return;
        }
        await delay(250,undefined,{signal:wait});
      }
    } catch(err){
      if(this.report?.status!=='busy')this.report={mode,status:'failed',time:Date.now()};
      throw err;
    }
  }

  async render(model:Profile,signal:AbortSignal,submit:()=>Promise<Buffer>) {
    const wait=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
    while(!await this.idle(wait))await delay(500,undefined,{signal:wait});
    const identity=await this.identity(model);
    const last=await this.latest(signal);
    // History also covers restarts and draws made from CanvasForge or the Web UI.
    const foreign=last.id && last.id!==this.clearedThrough && last.unet!==model.unet;
    if(this.needsReset || (this.model!==undefined && this.model!==identity) || foreign){
      await this.release('all',signal);
    }
    if(!await this.idle(signal))throw new Error('ComfyUI queue changed');
    signal.throwIfAborted();
    this.needsReset=true;
    const image=await submit();
    this.needsReset=false;
    this.model=identity;
    this.clearedThrough=undefined;
    return image;
  }
}
