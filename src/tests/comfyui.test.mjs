import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {ComfyEndpoint} from '../../bin/plugin/comfyui/index.js';
import {ComfyMemory} from '../../bin/plugin/comfyui/memory.js';
import {DrawingQueues} from '../../bin/harness/drawings.js';
import {dimensions,parsePrompt,settings,workflow} from '../../bin/plugin/comfyui/workflow.js';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';

const common = { vae: 'test-vae.safetensors', upscaler: { type: 'dlssnr', model: 'test-upscaler' } };
const config = settings.parse({
  port: 8188, timeoutSeconds: 600, baseScale: 1, refineScale: 1.25, refineDenoise: 0.3, upscale: 1.5,
  models: {
    anima: {
      ...common, unet: 'a.safetensors', clip: 'a-clip.safetensors', clipType: 'stable_diffusion',
      snapref: { adapter: 'test-ref.safetensors', mode: 'cs', refMegapixels: 1, tempDir: 'test-temp' },
      sampler: 'euler_ancestral', scheduler: 'normal', steps: 28, cfg: 4, zeroNegative: false,
      refineSampler: 'euler', refineScheduler: 'simple', refineSteps: 12, refineCfg: 4,
    },
    krea2: {
      ...common, unet: 'b.safetensors', clip: 'b-clip.safetensors', clipType: 'krea2',
      steps: 8, refineSteps: 8, cfg: 1, zeroNegative: true,
    },
  },
});
const cfg=loadConfig(new URL('../../config/harness.json',import.meta.url));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

test('ComfyUI requires reference dimensions and enforces the exact input pixel ceiling before rounding',()=>{
  for(const invalid of ['prompt','20','0x1000 x','400x-300 bad','1024x1024','1280x1251 invalid','1601x1000 large','1x1500000 extreme']){
    assert.ok(parsePrompt(invalid,config).error,invalid);
  }
  const valid=parsePrompt('1280 × 1250 雪中小屋\n日出',config);
  assert.deepEqual(valid,{size:{width:1280,height:1250},prompt:'雪中小屋\n日出'});
  const {final}=dimensions(valid.size,config);
  assert.ok(final.width*final.height>1600000);
  assert.deepEqual(parsePrompt('1024X768 snow',config).size,{width:1024,height:768});
});

test('model profiles keep their own samplers and share Lanczos plus DLSS NR',()=>{
  for(const name of ['anima','krea2']){
    const m=config.models[name];
    const g=workflow(config,m,{width:1024,height:1024},'sky',42);
    assert.equal(g['1'].inputs.unet_name,m.unet);
    assert.equal(g['2'].inputs.clip_name,m.clip);
    assert.equal(g['3'].inputs.vae_name,m.vae);
    assert.equal(g['5'].class_type,name==='krea2'?'ConditioningZeroOut':'CLIPTextEncode');
    assert.equal(g['6'].inputs.width,1024);
    assert.equal(g['7'].inputs.denoise,1);
    const sample=id=>['sampler_name','scheduler','steps','cfg'].map(k=>g[id].inputs[k]);
    assert.deepEqual(sample('7'),name==='anima'?['euler_ancestral','normal',28,4]:['euler','simple',8,1]);
    assert.deepEqual(sample('9'),name==='anima'?['euler','simple',12,4]:['euler','simple',8,1]);
    assert.equal(g['8'].inputs.width,1280);
    assert.deepEqual(g['8'].inputs.samples,['7',0]);
    assert.equal(g['9'].inputs.denoise,0.3);
    for(const k of ['model','positive','negative','seed'])assert.deepEqual(g['9'].inputs[k],g['7'].inputs[k]);
    assert.deepEqual(g['10'].inputs.samples,['9',0]);
    assert.ok(!Object.values(g).some(n=>['UpscaleModelLoader','ImageUpscaleWithModel'].includes(n.class_type)));
    assert.deepEqual(g['12'],{class_type:'ImageScale',inputs:{image:['10',0],upscale_method:'lanczos',
      width:1920,height:1920,crop:'disabled'}});
    assert.deepEqual(g['13'],{class_type:'DLSSNREnhance',inputs:{image:['12',0],
      model_name:'test-upscaler',strength:1,seed:42}});
    assert.equal(g['14'].class_type,'PreviewImage');
    assert.deepEqual(g['14'].inputs.images,['13',0]);
  }
});

test('a file-based upscaler still works when explicitly configured instead of DLSS NR',()=>{
  const legacy={...config.models.anima,upscaler:'RealESRGAN_x4plus_anime_6B.pth'};
  assert.ok(parsePrompt('160x640 tea',config,legacy).size);
  const g=workflow(config,legacy,{width:1024,height:1024},'sky',42);
  assert.equal(g['11'].inputs.model_name,legacy.upscaler);
  assert.equal(g['12'].class_type,'ImageUpscaleWithModel');
  assert.equal(g['13'].inputs.width,1920);
  assert.equal(g['13'].inputs.upscale_method,'area');
});

test('DLSS NR checks the final and padded geometry only on the DLSS path',()=>{
  const {anima,krea2}=config.models;
  assert.match(parsePrompt('160x640 tea',config,krea2).error,/DLSS NR/);
  assert.match(parsePrompt('160x640 tea',config,anima).error,/DLSS NR/);
  assert.match(parsePrompt('6000x256 tea',config,krea2).error,/8192/);
  assert.match(parsePrompt('3270x208 tea',{...config,upscale:2},krea2).error,/补边/);
  assert.ok(parsePrompt('768x768 tea',{...config,upscale:3},krea2).size);
  assert.match(parsePrompt('784x768 tea',{...config,upscale:3},krea2).error,/补边/);
  assert.deepEqual(dimensions({width:1024,height:704},config,krea2).final,{width:1920,height:1320});
  assert.deepEqual(dimensions({width:1280,height:1250},config,krea2),{
    base:{width:1280,height:1248},refined:{width:1600,height:1552},final:{width:2400,height:2328},
  });
  const model={...krea2,upscaler:{...krea2.upscaler,strength:0.65}};
  const g=workflow(config,model,{width:1024,height:704},'tea',0xffffffff);
  assert.equal(g['13'].inputs.seed,0xffffffff);
  assert.equal(g['13'].inputs.strength,0.65);
  assert.throws(()=>settings.parse({...config,models:{krea2:{...model,upscaler:{...model.upscaler,strength:1.1}}}}));
});

test('refinement controls can be tuned without changing the base or the other preset',()=>{
  const overrides={...config.models.anima,refineCfg:2.5,refineDenoise:0.15,refineScheduler:'normal'};
  const m=settings.parse({...config,models:{anima:overrides}}).models.anima;
  const g=workflow(config,m,{width:1024,height:1024},'snow',123);
  assert.equal(g['7'].inputs.cfg,4);
  assert.equal(g['7'].inputs.denoise,1);
  assert.equal(g['9'].inputs.cfg,2.5);
  assert.equal(g['9'].inputs.denoise,0.15);
  assert.equal(g['9'].inputs.scheduler,'normal');
  assert.equal(workflow(config,config.models.krea2,{width:1024,height:1024},'snow')['9'].inputs.denoise,0.3);
});

async function local(t,mode='ok',name='anima') {
  const tempDir=mkdtempSync(fileURLToPath(new URL('../../tmp/snapref-',import.meta.url)));
  t.after(()=>rmSync(tempDir,{recursive:true,force:true}));
  const m=structuredClone(config.models[name]),requests=[];
  if(m.snapref)m.snapref.tempDir=tempDir;
  const files={
    UNETLoader:['unet_name',m.unet],CLIPLoader:['clip_name',m.clip],
    VAELoader:['vae_name',m.vae],
    DLSSNREnhance:['model_name',m.upscaler.model],
    SnapRef:['adapter',m.snapref?.adapter],
  };
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks)):undefined;
    requests.push({path:req.url,body});
    const send=value=>res.end(JSON.stringify(value));
    if(req.url.startsWith('/object_info/')){
      const node=req.url.split('/').at(-1);
      if(node==='DLSSNREnhance' && mode==='no-plugin')return send({});
      if(node==='SnapRef' && mode==='no-snapref')return send({});
      const [field,file]=files[node];
      return send({[node]:{input:{required:{[field]:[[mode==='missing'?'other':file]]}}}});
    }
    if(req.url==='/prompt'){
      if(body.prompt['15']){
        const file=body.prompt['15'].inputs.image;
        assert.match(file,/^pot-snapref-[0-9a-f-]{36}\.png \[temp\]$/);
        assert.deepEqual(readFileSync(tempDir+'/'+file.slice(0,-7)),png);
      }
      if(mode==='fail'){res.writeHead(400);return res.end();}
      return send({prompt_id:body.prompt_id});
    }
    if(req.url.startsWith('/history/')){
      const id=req.url.split('/').at(-1);
      if (mode==='transient' && requests.filter(r=>r.path===req.url).length===1) return res.writeHead(503).end();
      if (mode==='denied') return res.writeHead(403).end();
      return send(mode==='wait'?{}:{[id]:{status:{status_str:'success'},outputs:{
        14:{images:[{filename:'local.png',type:'temp',subfolder:''}]},
      }}});
    }
    if(req.url.startsWith('/view?'))return res.end(png);
    if(req.url==='/queue'&&!body)return send({queue_running:[],queue_pending:[]});
    if(req.url==='/history?max_items=1')return send({});
    if(['/queue','/interrupt'].includes(req.url))return send({});
    res.writeHead(404);res.end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const endpoint=new ComfyEndpoint({...config,port:server.address().port},m);
  const sent=[],calls=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){calls.push(req);throw Error('unexpected');}}});
  const bot=new Harness(cfg,{models,draw:{endpoints:new Map([[name,endpoint]])},
    output:{async send(r){sent.push(r);}}});
  const submit=(id,prompt,authorized=true,loadReference)=>bot.receive({groupId:'qq:123:group:G',userId:'u',id:String(id),
    text:'/draw #'+name+' '+prompt},undefined,{registered:()=>authorized,register:()=>false,loadReference});
  return {bot,submit,requests,sent,calls,tempDir};
}

test('quoted Anima uses the temporary original in SnapRef on the base pass only',async t=>{
  for(const mode of ['ok','fail']){
    const {bot,submit,requests,sent,calls,tempDir}=await local(t,mode);
    submit(1,'1024x1024 library',true,async()=>png);
    await bot.flush();
    const g=requests.find(r=>r.path==='/prompt').body.prompt;
    assert.equal(g['15'].class_type,'LoadImage');
    assert.deepEqual(g['16'],{class_type:'SnapRef',inputs:{model:['1',0],clip:['2',0],vae:['3',0],
      image:['15',0],adapter:'test-ref.safetensors',mode:'cs',ref_in_uncond:false,ref_megapixels:1}});
    assert.deepEqual(g['7'].inputs.model,['16',0]);
    assert.deepEqual(g['9'].inputs.model,['1',0]);
    assert.equal(g['6'].inputs.width,1024);
    assert.equal(g['12'].inputs.width,1920);
    assert.equal(g['13'].class_type,'DLSSNREnhance');
    assert.deepEqual(readdirSync(tempDir),[]);
    assert.equal(calls.length,0);
    assert.equal(sent[0].segments[0].text,'已开始绘图');
    assert.equal(sent[1].segments[0].type,mode==='ok'?'image':'text');
  }
});

test('refc and refs are per-job selectors and only change the base SnapRef mode',async t=>{
  const {bot,submit,requests,calls,tempDir}=await local(t);
  const load=async()=>png;
  submit(1,'1024x1024 refc reading，   books',true,load);
  submit(2,'1024x1024 refs a red fox',true,load);
  submit(3,'1024x1024 portrait',true,load);
  submit(4,'REFC 1024 × 1024\nnight sky',true,load);
  submit(5,'1024x1024 refs unquoted');
  await bot.flush();
  const graphs=requests.filter(r=>r.path==='/prompt').map(r=>r.body.prompt);
  assert.deepEqual(graphs.map(g=>[g['16']?.inputs.mode,g['4'].inputs.text]),[
    ['char','reading, books'],['style','a red fox'],['cs','portrait'],['char','night sky'],[undefined,'refs unquoted'],
  ]);
  for(const graph of graphs){
    assert.deepEqual(graph['7'].inputs.model,[graph['16']?'16':'1',0]);
    assert.deepEqual(graph['9'].inputs.model,['1',0]);
  }
  assert.equal(config.models.anima.snapref.mode,'cs');
  assert.deepEqual(calls,[]);
  assert.deepEqual(readdirSync(tempDir),[]);
});

test('ambiguous or empty SnapRef selectors stop before download and leave literal prompt words alone',async t=>{
  const {bot,submit,requests,sent}=await local(t);
  let loads=0;
  for(const [i,text] of ['1024x1024 refc','1024x1024 refs refc sky','refs 1024x1024 refs sky'].entries()){
    submit(i,text,true,async()=>{loads++;return png;});
  }
  await bot.flush();
  assert.equal(loads,0);
  assert.equal(requests.length,0);
  assert.match(sent[0].segments[0].text,/提示词/);
  assert.match(sent[1].segments[0].text,/只能选一个/);
  assert.match(sent[2].segments[0].text,/只能选一个/);
  for(const prompt of ['refsheet','refclock in the rain','a list of refs','refs, style']){
    assert.equal(parsePrompt('640x640 '+prompt,config,config.models.anima,true).prompt,prompt);
  }
  const krea=await local(t,'ok','krea2');
  krea.submit(1,'1024x1024 refs paper',true,async()=>{loads++;return png;});
  await krea.bot.flush();
  assert.equal(krea.requests.find(r=>r.path==='/prompt').body.prompt['4'].inputs.text,'refs paper');
  assert.equal(loads,0);
});

test('missing reference or adapter rejects before ACK, ordinary Anima and Krea2 keep working',async t=>{
  let loads=0;
  const load=async()=>{loads++;return undefined;};
  for(const [name,mode] of [['anima','no-snapref'],['anima','ok'],['krea2','ok']]){
    const {bot,submit,requests,sent}=await local(t,mode,name);
    submit(1,'1024x1024 tea',false,load);
    submit(2,'1024x1024 tea',true,load);
    submit(3,'1024x1024 tea');
    await bot.flush();
    const jobs=requests.filter(r=>r.path==='/prompt');
    assert.equal(jobs.length,name==='anima'?1:2);
    assert.ok(jobs.every(r=>!r.body.prompt['16'] && r.body.prompt['7'].inputs.model[0]==='1'));
    assert.equal(requests.filter(r=>r.path==='/object_info/SnapRef').length,name==='anima'?1:0);
    assert.match(sent[0].segments[0].text,/注册/);
    if(name==='anima')assert.match(sent[1].segments[0].text,mode==='ok'?/引用的原图/:/SnapRef/);
  }
  assert.equal(loads,1);
});

test('registered ComfyUI route validates before admission, submits only the prompt and sends an image without text',async t=>{
  const {bot,submit,requests,sent,calls}=await local(t);
  submit(1,'a prompt');submit(2,'2048x2048 large');submit(3,'1024x1024 snow',false);
  await bot.flush();
  assert.equal(requests.length,0);
  assert.match(sent[0].segments[0].text,/参考尺寸/);
  assert.match(sent[1].segments[0].text,/1,600,000/);
  assert.match(sent[2].segments[0].text,/注册/);
  submit(4,'1024x1024 snow。，山峰，。clouds..,   sunset，．fog.,');
  await bot.flush();
  const req=requests.find(r=>r.path==='/prompt');
  assert.equal(req.body.prompt['4'].inputs.text,'snow, 山峰.clouds, sunset.fog, ');
  assert.equal(req.body.prompt['6'].inputs.width,1024);
  assert.deepEqual(Object.keys(req.body).sort(),['prompt','prompt_id']);
  assert.equal(sent[3].segments[0].text,'已开始绘图');
  assert.equal(sent[4].sequence,2);
  assert.deepEqual(sent[4].segments,[{type:'image',data:png}]);
  assert.equal(calls.length,0);
});

for(const name of ['anima','krea2'])test(name+' checks the DLSS plugin and weights before acknowledging, without requiring ESRGAN',async t=>{
  for(const mode of ['no-plugin','missing','ok']){
    const {bot,submit,requests,sent}=await local(t,mode,name);
    submit(1,'1024x704 tea');await bot.flush();
    assert.ok(requests.some(r=>r.path==='/object_info/DLSSNREnhance'));
    assert.ok(!requests.some(r=>r.path==='/object_info/UpscaleModelLoader'));
    if(mode==='ok'){
      assert.equal(requests.find(r=>r.path==='/prompt').body.prompt['13'].class_type,'DLSSNREnhance');
      assert.equal(sent[0].segments[0].text,'已开始绘图');
      assert.deepEqual(sent[1].segments,[{type:'image',data:png}]);
    }else{
      assert.equal(sent.length,1);
      assert.match(sent[0].segments[0].text,/DLSS NR/);
      assert.ok(requests.every(r=>r.path.startsWith('/object_info/')));
    }
  }
});

test('ComfyUI missing weights cannot trigger a start acknowledgement or an image job',async t=>{
  const {bot,submit,requests,sent}=await local(t,'missing');
  submit(1,'1024x1024 mountain');await bot.flush();
  assert.equal(sent.length,1);
  assert.match(sent[0].segments[0].text,/缺少/);
  assert.ok(requests.every(r=>r.path.startsWith('/object_info/')));
});

test('disconnect cancels only the submitted ComfyUI prompt, without delivering a late response',async t=>{
  const {bot,submit,requests,sent,tempDir}=await local(t,'wait');
  submit(1,'1024x1024 water',true,async()=>png);await bot.scheduler.idle();
  for(let i=0;i<100&&!requests.some(r=>r.path.startsWith('/history/'));i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(readdirSync(tempDir).length,1);
  bot.cancelGroups(()=>true);await bot.flush();
  assert.deepEqual(readdirSync(tempDir),[]);
  const id=requests.find(r=>r.path==='/prompt').body.prompt_id;
  assert.deepEqual(requests.find(r=>r.path==='/queue'&&r.body).body,{delete:[id]});
  assert.deepEqual(requests.find(r=>r.path==='/interrupt').body,{prompt_id:id});
  assert.equal(sent.length,1);
});

function backend(modelsDir) {
  const state={busy:false,latest:{},reserved:0,release:{completed:true,cache_cleared:true,memory:{rss_released:123}}};
  const calls=[],frees=[];
  const memory=new ComfyMemory({...config,modelsDir},async(path,signal,body)=>{
    signal.throwIfAborted();
    calls.push(path);
    const json=v=>Buffer.from(JSON.stringify(v));
    switch(path){
      case '/queue':return json({queue_running:[],queue_pending:state.busy?[[1]]:[]});
      case '/history?max_items=1':return json(state.latest);
      case '/free':frees.push(body);state.duringRelease?.();return json(state.release);
      case '/system_stats':return json({devices:[{torch_vram_total:state.reserved,vram_free:456}],system:{ram_free:789}});
      default:throw Error('unexpected '+path);
    }
  });
  const draw=(name,signal=AbortSignal.timeout(2000))=>memory.render(config.models[name],signal,async()=>{
    calls.push('draw:'+name);
    return png;
  });
  return {state,calls,frees,memory,draw};
}

test('ComfyUI reuses the current weights, detects replacements and fully releases before a switch',async t=>{
  const root=mkdtempSync(fileURLToPath(new URL('../../tmp/weights-',import.meta.url)));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(root+'/diffusion_models');
  const path=root+'/diffusion_models/'+config.models.anima.unet;
  writeFileSync(path,'first');
  const {memory,frees,calls,draw}=backend(root);
  await draw('anima');
  await draw('anima');
  assert.equal(frees.length,0);
  writeFileSync(path,'replacement');
  await draw('anima');
  await draw('krea2');
  await draw('krea2');
  assert.deepEqual(calls.filter(c=>c.startsWith('draw')||c==='/free'),
    ['draw:anima','draw:anima','/free','draw:anima','/free','draw:krea2','draw:krea2']);
  for(const free of frees)assert.deepEqual(free,{unload_models:true,free_memory:true,wait:true});
  assert.equal(memory.snapshot().rssReleased,123);
  await memory.release('vram');
  assert.deepEqual(frees.at(-1),{unload_models:true,free_memory:false,wait:true});
  await draw('krea2');
  assert.equal(frees.length,3);
});

test('a foreign workflow is checked on startup and manual cache release avoids a second purge',async()=>{
  const {memory,state,frees,draw}=backend();
  state.latest={id:{status:{status_str:'success'},prompt:[1,'id',{
    1:{class_type:'UNETLoader',inputs:{unet_name:config.models.krea2.unet}},
    2:{class_type:'CLIPTextEncode',inputs:{text:'private text'}},
  }]}};
  await draw('anima');
  assert.equal(frees.length,1);
  assert.doesNotMatch(JSON.stringify(memory.snapshot()),/private text|safetensors/);
  await memory.release('all');
  await draw('anima');
  assert.equal(frees.length,2);
});

test('foreign work blocks manual release and a cancelled wait submits and interrupts nothing',async()=>{
  const {memory,state,calls,draw}=backend();
  state.busy=true;
  await assert.rejects(memory.release('all'),/busy/);
  assert.equal(memory.snapshot().status,'busy');
  const controller=new AbortController();
  const result=draw('krea2',controller.signal);
  controller.abort();
  await assert.rejects(result);
  assert.ok(calls.every(p=>['/history?max_items=1','/system_stats','/queue'].includes(p)));
});

test('unconfirmed cleanup and excessive reserved VRAM stop the next model from loading',async()=>{
  const {memory,state,calls,draw}=backend();
  await draw('anima');
  for(const reply of [{completed:false},{completed:true,cache_cleared:false},{}]){
    state.release=reply;
    await assert.rejects(draw('krea2'));
    assert.equal(memory.snapshot().status,'failed');
  }
  state.release={completed:true,cache_cleared:true};
  state.reserved=257*1024*1024;
  const controller=new AbortController();
  const block=draw('krea2',controller.signal);
  setImmediate(()=>controller.abort());
  await assert.rejects(block);
  assert.equal(calls.filter(c=>c==='draw:krea2').length,0);
  state.reserved=256*1024*1024;
  await draw('krea2');
  assert.equal(calls.at(-1),'draw:krea2');
});

test('a foreign draw racing the release invalidates the cleanup even after a positive acknowledgement',async()=>{
  const {memory,state,calls,draw}=backend();
  await draw('anima');
  state.duringRelease=()=>{state.latest={external:{status:{status_str:'success'}}};};
  await assert.rejects(draw('krea2'),/history changed/);
  assert.equal(memory.snapshot().status,'failed');
  assert.equal(calls.includes('draw:krea2'),false);
  delete state.duringRelease;
  await draw('krea2');
  assert.equal(calls.filter(c=>c==='/free').length,2);
});

test('manual maintenance cannot overlap the named lane and leaves the regular lane available',async()=>{
  const {promise,resolve}=Promise.withResolvers();
  const events=[];
  const provider={generate:async job=>{events.push(job.model??'regular');return png;}};
  const queues=new DrawingQueues(cfg.drawing,{codex:provider,endpoints:new Map([['anima',provider]]),
    memory:{snapshot:()=>undefined,release:()=>promise}});
  assert.equal(queues.releaseMemory('all'),true);
  assert.equal(queues.releaseMemory('vram'),false);
  for(const model of ['anima',undefined]){
    queues.offer({model,groupId:'qq:bot:g:1',userId:'u'},()=>true,async()=>{}).start();
  }
  assert.deepEqual(events,['regular']);
  assert.equal(queues.snapshot().memory.releasing,true);
  resolve();
  await queues.idle();
  assert.deepEqual(events,['regular','anima']);
  const pending=queues.offer({model:'anima',groupId:'qq:bot:g:1',userId:'u'},()=>true,async()=>{});
  assert.equal(queues.releaseMemory('vram'),false);
  pending.cancel();
});

test('a temporary ComfyUI history failure only repeats the read, while rejection cleans up its own job',async t=>{
  for (const mode of ['transient','denied']) {
    const {bot,submit,requests,sent}=await local(t,mode);
    submit(1,'1024x1024 sunset');
    await bot.flush();
    const jobs=requests.filter(r=>r.path==='/prompt');
    assert.equal(jobs.length,1);
    const id=jobs[0].body.prompt_id;
    assert.equal(requests.filter(r=>r.path==='/history/'+id).length,mode==='transient'?2:1);
    assert.equal(sent[1].segments[0].type,mode==='transient'?'image':'text');
    assert.deepEqual(requests.filter(r=>r.path==='/queue' && r.body).map(r=>r.body),mode==='denied'?[{delete:[id]}]:[]);
    assert.deepEqual(requests.filter(r=>r.path==='/interrupt').map(r=>r.body),mode==='denied'?[{prompt_id:id}]:[]);
  }
});
