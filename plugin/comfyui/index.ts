import {randomUUID} from 'node:crypto';
import {constants,existsSync,readFileSync} from 'node:fs';
import {access,open,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {request} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {imageType,qqImageLimit} from '../../shared/media.js';
import type {DrawingProvider} from '../../shared/drawing.js';
import type {DrawingRequest} from '../../shared/drawing.js';
import {parsePrompt,settings,workflow,type Profile,type Settings} from './workflow.js';
import {ComfyMemory,type Call} from './memory.js';

class ComfyHttpError extends Error {
  constructor(readonly status:number) {super('ComfyUI request failed');}
}

function transientPoll(error:unknown) {
  if (error instanceof ComfyHttpError) return error.status===408 || error.status===429 || error.status>=500;
  if (error instanceof SyntaxError) return true;
  return error instanceof Error && (['AbortError','TimeoutError'].includes(error.name) ||
    ['ECONNRESET','ECONNREFUSED','EPIPE','ETIMEDOUT'].includes((error as NodeJS.ErrnoException).code ?? ''));
}

// Only access the operator's loopback service. Chat text cannot change the
// target, select filesystem paths, inject nodes or override sampler settings.
function transport(port:number):Call {
  return (path,signal,body,timeout=10000)=>{
    const abort=AbortSignal.any([signal,AbortSignal.timeout(timeout)]);
    return new Promise<Buffer>((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port,path,method:body?'POST':'GET',
        agent:false,signal:abort,headers:body?{'Content-Type':'application/json'}:{}},res=>{
        const chunks:Buffer[]=[];
        let received=0;
        res.on('error',reject);
        res.on('data',(chunk:Buffer)=>{
          received+=chunk.length;
          if(received>32*1024*1024){res.destroy(new Error('Oversized ComfyUI response'));return;}
          chunks.push(chunk);
        });
        res.on('end',()=>{
          if(res.statusCode!==200)reject(new ComfyHttpError(res.statusCode ?? 0));
          else resolve(Buffer.concat(chunks));
        });
      });
      req.on('error',reject);
      req.end(body?JSON.stringify(body):undefined);
    });
  };
}

export class ComfyEndpoint implements DrawingProvider {
  private readonly call:Call;
  constructor(private readonly config:Settings,private readonly model:Profile,
      private readonly memory=new ComfyMemory(config,transport(config.port))) {
    this.call=memory.call;
  }

  get supportsReference(){return !!this.model.snapref;}

  private referenceDir(){
    const dir=this.model.snapref!.tempDir;
    return dir.startsWith('~/')?join(homedir(),dir.slice(2)):dir;
  }

  async prepare(value:string,signal:AbortSignal,withReference=false) {
    const parsed=parsePrompt(value,this.config,this.model,withReference);
    if(parsed.error)return {error:parsed.error};
    const post=this.model.upscaler;
    const checks:[string,string,string][]=[
      ['UNETLoader','unet_name',this.model.unet],
      ['CLIPLoader','clip_name',this.model.clip],
      ['VAELoader','vae_name',this.model.vae],
      typeof post==='string'?['UpscaleModelLoader','model_name',post]:
        ['DLSSNREnhance','model_name',post.model],
    ];
    if(withReference){
      if(!this.model.snapref)return {error:'此模型未配置 SnapRef。'};
      try {await access(this.referenceDir(),constants.W_OK|constants.X_OK);}
      catch {return {error:'ComfyUI 参考图临时目录不可用，未接单。'};}
      checks.push(['SnapRef','adapter',this.model.snapref.adapter]);
    }
    try {
      const ready=await Promise.all(checks.map(async ([type,field,file])=>{
        const info=JSON.parse((await this.call('/object_info/'+type,signal,undefined,2200)).toString());
        const input=info[type]?.input?.required?.[field];
        const files=Array.isArray(input?.[0])?input[0]:input?.[1]?.options;
        return Array.isArray(files)&&files.includes(file);
      }));
      if(withReference && !ready.at(-1))return {error:'ComfyUI 缺少 SnapRef 插件或适配器，未接单。'};
      if(typeof post!=='string' && !ready[3])return {error:'ComfyUI 缺少 DLSS NR 插件或权重，未接单。'};
      if(!ready.every(Boolean))return {error:'ComfyUI 缺少指定模型或配套权重，未接单。'};
    } catch {
      signal.throwIfAborted();
      return {error:'本地 ComfyUI 暂不可用，未接单。'};
    }
    return {size:parsed.size!,prompt:parsed.prompt!,referenceMode:parsed.referenceMode};
  }

  async generate(job:DrawingRequest,signal:AbortSignal) {
    const {size,referenceImage}=job;
    if (!size)throw new Error('Missing ComfyUI reference size');
    const abort=AbortSignal.any([signal,AbortSignal.timeout(this.config.timeoutSeconds*1000)]);
    return this.memory.render(this.model,abort,async()=>{
      const render=(file?:string)=>this.submit(workflow(this.config,this.model,size,job.prompt,undefined,file,job.referenceMode),abort);
      if(!referenceImage)return render();
      const type=imageType(referenceImage);
      if(!this.supportsReference || !type)throw new Error('Invalid reference image');
      // LoadImage resolves [temp] inside the local ComfyUI process. Only the
      // random basename goes into its history, never QQ metadata or raw bytes.
      const file='pot-snapref-'+randomUUID()+'.'+type.slice(6);
      const path=join(this.referenceDir(),file);
      const handle=await open(path,'wx',0o600);
      try {
        try {await handle.writeFile(referenceImage,{signal:abort});}
        finally {await handle.close();}
        abort.throwIfAborted();
        return await render(file);
      } finally {
        await unlink(path).catch(err=>{if(err.code!=='ENOENT')throw err;});
      }
    });
  }

  private async submit(prompt:ReturnType<typeof workflow>,abort:AbortSignal) {
    const id=randomUUID();
    let submitted=false,finished=false;
    try {
      const receipt=JSON.parse((await this.call('/prompt',abort,{prompt_id:id,prompt})).toString());
      if(receipt.prompt_id!==id)throw new Error('Mismatched ComfyUI job');
      submitted=true;
      let failures=0;
      for (;;) {
        let entry;
        try {
          entry=JSON.parse((await this.call('/history/'+id,abort)).toString())[id];
          failures=0;
        } catch (error) {
          abort.throwIfAborted();
          if (!transientPoll(error)) throw error;
          // Keep the same prompt ID and the original render deadline.
          await delay(Math.min(5000,1000*++failures),undefined,{signal:abort});
          continue;
        }
        if(entry) {
          finished=true;
          if(entry.status?.status_str==='error')throw new Error('ComfyUI render failed');
          const file=z.object({filename:z.string().min(1).max(512),subfolder:z.string().max(512).default(''),
            type:z.enum(['temp','output'])}).parse(entry.outputs?.['14']?.images?.[0]);
          const params=new URLSearchParams(file);
          // The local ComfyUI view endpoint re-encodes JPEG at full resolution.
          // Keep the original PNG when it fits the direct QQ upload limit.
          for(const quality of [0,92,82,70]) {
            if(quality)params.set('preview','jpeg;'+quality);
            const image=await this.call('/view?'+params.toString(),abort);
            const mime=imageType(image);
            if(image.length<qqImageLimit && (mime==='image/png'||mime==='image/jpeg'))return image;
          }
          throw new Error('Drawing does not fit direct upload');
        }
        await delay(1000,undefined,{signal:abort});
      }
    } finally {
      if(!finished && (submitted || abort.aborted)) {
        // Never clear the global queue or interrupt a different client's job.
        const cleanup=AbortSignal.timeout(2000);
        await this.call('/queue',cleanup,{delete:[id]}).catch(()=>{});
        await this.call('/interrupt',cleanup,{prompt_id:id}).catch(()=>{});
      }
    }
  }
}

export function comfyProviders(path:string) {
  if(!existsSync(path))return {endpoints:new Map<string,ComfyEndpoint>()};
  const config=settings.parse(JSON.parse(readFileSync(path,'utf8')));
  const memory=new ComfyMemory(config,transport(config.port));
  const endpoints=new Map(Object.entries(config.models).map(([name,model])=>[name,new ComfyEndpoint(config,model,memory)]));
  return {endpoints,memory};
}
