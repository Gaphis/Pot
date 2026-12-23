import {randomInt} from 'node:crypto';
import {z} from 'zod';

const name=z.string().trim().min(1).max(256);
const samplerName=z.enum(['euler','euler_ancestral']);
const scheduler=z.enum(['simple','normal']);
const guidance=z.number().min(0).max(30);
const denoise=z.number().min(0).max(1);
const upscaler=z.union([name,z.strictObject({
  type:z.literal('dlssnr'),model:name,strength:z.number().min(0).max(1).default(1),
})]);
const profile=z.strictObject({
  unet:name,clip:name,clipType:z.enum(['stable_diffusion','krea2']),vae:name,upscaler,
  snapref:z.strictObject({
    adapter:name,mode:z.enum(['cs','char','style']),refMegapixels:z.number().min(0.25).max(2),tempDir:name,
  }).optional(),
  steps:z.int().min(1).max(100),refineSteps:z.int().min(1).max(100),
  sampler:samplerName.default('euler'),scheduler:scheduler.default('simple'),cfg:guidance,
  refineSampler:samplerName.optional(),refineScheduler:scheduler.optional(),
  refineCfg:guidance.optional(),refineDenoise:denoise.optional(),zeroNegative:z.boolean(),
});
export const settings=z.strictObject({
  port:z.int().min(1).max(65535),timeoutSeconds:z.int().min(10).max(3600),
  baseScale:z.number().positive().max(1),refineScale:z.number().min(1).max(2),
  refineDenoise:denoise,upscale:z.number().min(1).max(4),modelsDir:name.optional(),
  models:z.record(z.string().regex(/^[a-z0-9_-]+$/),profile),
});
export type Settings=z.infer<typeof settings>;
export type Profile=z.infer<typeof profile>;
export type Size={width:number;height:number};
type Graph=Record<string,{class_type:string;inputs:Record<string,unknown>}>;

// Match NativeNetworkGeometry::Free in the installed DLSS NR plugin.
function validateDlss({width,height}:Size) {
  if(Math.min(width,height)<320 || Math.max(width,height)>8192)
    throw new RangeError('DLSS NR 要求最终宽高均在 320 至 8192 像素以内，请调整参考尺寸。');
  let w=Math.ceil(width/64)*64,h=Math.ceil(height/64)*64;
  if(h===1088)h=1152;
  if(w%256===0 && h%256===0)w+=64;
  if(w>8192 || h>8192 || w*h>3840*2176)
    throw new RangeError('补边后超出 DLSS NR 处理上限，请降低参考尺寸。');
}

export function dimensions(reference:Size,config:Settings,model?:Profile) {
  const {width,height}=reference;
  if (![width,height].every(n=>Number.isSafeInteger(n)&&n>0) || width*height>1_600_000)
    throw new RangeError('参考尺寸不能超过 1,600,000 像素。');
  // Both diffusion models use 8-pixel VAE cells and 2x2 latent patches.
  function scale(from:Size,factor:number,align:number) {
    const side=(n:number)=>Math.floor(n*factor/align)*align;
    return {width:side(from.width),height:side(from.height)};
  }
  const base=scale(reference,config.baseScale,16);
  const refined=scale(base,config.refineScale,16);
  const final=scale(refined,config.upscale,1);
  if (Math.min(base.width,base.height)<16 || Math.min(refined.width,refined.height)<64 ||
      Math.max(final.width,final.height)>16384) throw new RangeError('宽高超出 ComfyUI 节点支持范围。');
  if(model && typeof model.upscaler!=='string')validateDlss(final);
  return {base,refined,final};
}

const referenceWord=/^(refc|refs)(?=\s|$)/iu;

export function parsePrompt(value:string,config:Settings,model?:Profile,withReference=false) {
  const text=value.trim();
  const prefix=withReference?referenceWord.exec(text)?.[0]:undefined;
  const match=/^(\d+)\s*[xX×]\s*(\d+)\s+([\s\S]+)$/u.exec(prefix?text.slice(prefix.length).trimStart():text);
  if(!match)return {error:'请指定参考尺寸，例如 /draw #anima 1024x1024 雪山'};
  const size={width:Number(match[1]),height:Number(match[2])};
  try {dimensions(size,config,model);}
  catch(err){return {error:err instanceof RangeError?err.message:'参考尺寸无效。'};}
  let prompt=match[3]!.trim();
  if(withReference){
    const word=prefix??referenceWord.exec(prompt)?.[0];
    if(word){
      if(!prefix)prompt=prompt.slice(word.length).trimStart();
      if(!prompt)return {error:'请在参考模式后填写绘图提示词。'};
      if(referenceWord.test(prompt))return {error:'refc 和 refs 只能选一个，同时参考角色和画风请省略指令字。'};
      const referenceMode=word.toLowerCase()==='refc'?'char' as const:'style' as const;
      return {size,prompt,referenceMode};
    }
  }
  return {size,prompt};
}

export function workflow(config:Settings,model:Profile,reference:Size,prompt:string,
    seed=randomInt(0,2**32),referenceFile?:string,referenceMode?:'char'|'style'):Graph {
  const {base,refined,final}=dimensions(reference,config,model);
  const sampler={model:['1',0],positive:['4',0],negative:['5',0],seed};
  const conditioning:Graph={};
  if(referenceFile!==undefined){
    const adapter=model.snapref;
    if(!adapter || !/^pot-snapref-[a-f0-9-]{36}\.(png|jpeg|webp|gif)$/.test(referenceFile))
      throw new Error('Invalid SnapRef input');
    conditioning['15']={class_type:'LoadImage',inputs:{image:referenceFile+' [temp]'}};
    conditioning['16']={class_type:'SnapRef',inputs:{
      model:['1',0],clip:['2',0],vae:['3',0],image:['15',0],adapter:adapter.adapter,
      mode:referenceMode??adapter.mode,ref_in_uncond:false,ref_megapixels:adapter.refMegapixels,
    }};
  }
  const post=model.upscaler;
  const finish:Graph=typeof post==='string'?{
    '11': {class_type:'UpscaleModelLoader',inputs:{model_name:post}},
    '12': {class_type:'ImageUpscaleWithModel',inputs:{image:['10',0],upscale_model:['11',0]}},
    '13': {class_type:'ImageScale',inputs:{image:['12',0],upscale_method:'area',...final,crop:'disabled'}},
  }:{
    // DLSS NR preserves dimensions. Resize once before enhancing at delivery size.
    '12': {class_type:'ImageScale',inputs:{image:['10',0],upscale_method:'lanczos',...final,crop:'disabled'}},
    '13': {class_type:'DLSSNREnhance',inputs:{image:['12',0],model_name:post.model,
      strength:post.strength,seed:seed>>>0}},
  };
  return {
    '1': {class_type:'UNETLoader',inputs:{unet_name:model.unet,weight_dtype:'default'}},
    '2': {class_type:'CLIPLoader',inputs:{clip_name:model.clip,type:model.clipType,device:'default'}},
    '3': {class_type:'VAELoader',inputs:{vae_name:model.vae}},
    '4': {class_type:'CLIPTextEncode',inputs:{clip:['2',0],text:prompt}},
    '5': model.zeroNegative ? {class_type:'ConditioningZeroOut',inputs:{conditioning:['4',0]}} :
      {class_type:'CLIPTextEncode',inputs:{clip:['2',0],text:''}},
    '6': {class_type:'EmptyLatentImage',inputs:{...base,batch_size:1}},
    ...conditioning,
    // The adapter wraps only the first sampler. Refinement uses the original model.
    '7': {class_type:'KSampler',inputs:{...sampler,model:referenceFile?['16',0]:sampler.model,
      latent_image:['6',0],steps:model.steps,denoise:1,
      cfg:model.cfg,sampler_name:model.sampler,scheduler:model.scheduler}},
    '8': {class_type:'LatentUpscale',inputs:{samples:['7',0],upscale_method:'bislerp',...refined,crop:'disabled'}},
    '9': {class_type:'KSampler',inputs:{...sampler,latent_image:['8',0],steps:model.refineSteps,
      cfg:model.refineCfg??model.cfg,denoise:model.refineDenoise??config.refineDenoise,
      sampler_name:model.refineSampler??model.sampler,scheduler:model.refineScheduler??model.scheduler}},
    '10': {class_type:'VAEDecodeTiled',inputs:{samples:['9',0],vae:['3',0],tile_size:256,overlap:64,
      temporal_size:64,temporal_overlap:8}},
    ...finish,
    '14': {class_type:'PreviewImage',inputs:{images:['13',0]}},
  };
}
