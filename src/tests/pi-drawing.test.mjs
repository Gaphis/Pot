import {modelReply} from './tool-fixtures.mjs';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {PiProvider} from '../../bin/harness/pi-provider.js';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,mkdtempSync,rmSync,writeFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {fitUpload} from '../../bin/plugin/providers/chatgpt-image/draw.js';
import {drawImage} from '../../bin/bridge/pi-drawing.js';
import {fingerprint,readImage} from '../../bin/bridge/image-file.js';
import {requestSchema} from '../../bin/bridge/protocol.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {UsageMeter} from '../../bin/harness/usage.js';
import {loadConfig} from '../../bin/harness/config.js';

const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const generated=Buffer.concat([png,Buffer.from('generated')]);
const target={provider:'openai-codex',model:'gpt-test',ready:true,reasoning:'low',images:true,search:false,imageGeneration:true};
const catalogModel={...target,id:target.model,input:['text','image'],api:'openai-codex-responses',baseUrl:'https://chatgpt.com/backend-api'};
const usage={input:100,output:38,cacheRead:20,cacheWrite:0,totalTokens:158};
const params={model:target.model,prompt:'blue background',timeoutMs:300000};

test('Pi drawing has only the image tool, sends the verified original for edits and accepts only final tool results',async t=>{
  const dir=mkdtempSync(fileURLToPath(new URL('../../tmp/pi-worker-',import.meta.url)));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const signal=AbortSignal.timeout(5000);
  const calls=[];
  let emit=true;
  const runtime={getModel:()=>catalogModel,async completeSimple(model,context,opts){
    const payload=opts.onPayload({});
    calls.push({context,payload});
    assert.equal(opts.maxRetries,0);
    assert.equal(opts.reasoning,'low');
    assert.equal(payload.parallel_tool_calls,false);
    assert.deepEqual(payload.tools.map(t=>t.type),['image_generation']);
    const action=payload.tools[0].action;
    const item={type:'image_generation_call',status:'completed',action,result:generated.toString('base64')};
    opts.onProviderStreamEvent({type:'response.output_item.added',item});
    opts.onProviderStreamEvent({type:'response.output_item.done',item:{...item,status:'failed'}});
    opts.onProviderStreamEvent({type:'response.output_item.done',item:{...item,action:action==='edit'?'generate':'edit'}});
    const response={usage:{input_tokens_details:{cached_tokens:20}},output:emit?[item]:[]};
    opts.onProviderStreamEvent({type:'response.completed',response});
    return {usage,content:[{type:'text',text:'not an image'}]};
  }};
  const pi={selection:target,runtime};
  writeFileSync(dir+'/'+fingerprint(png)+'.bin',png);
  const request={...params,imageSha256:fingerprint(png)};
  const result=await drawImage(pi,dir,request,signal);
  assert.deepEqual(result.usage,{...usage,cacheReported:true});
  assert.deepEqual((await readImage(dir,result.imageSha256)).bytes,generated);
  assert.equal(calls[0].payload.tools[0].action,'edit');
  assert.equal(calls[0].context.messages[0].content[1].data,png.toString('base64'));
  emit=false;
  await assert.rejects(drawImage(pi,dir,params,signal),{code:'DRAW_ACTION_MISMATCH'});
  assert.equal(calls[1].payload.tools[0].action,'generate');
  assert.equal(calls[1].context.messages[0].content.length,1);
  await assert.rejects(drawImage(pi,dir,{...request,model:'other'},signal),{code:'DRAW_DISABLED'});
  await assert.rejects(drawImage(pi,dir,{...request,imageSha256:'0'.repeat(64)},signal),{code:'IMAGE_UNAVAILABLE'});
  assert.equal(calls.length,2);
  assert.equal(readdirSync(dir).length,2);
  assert.equal(await fitUpload(png,signal),png);
  for(const bad of [{imageSha256:'../../other'},{url:'https://example.com/'},{prompt:''},{timeoutMs:600000}]){
    assert.ok(!requestSchema.safeParse({id:'1',method:'draw',params:{...params,...bad}}).success);
  }
});

test('a rejected drawing stream preserves reported usage without leaking the provider message',async()=>{
  const runtime={getModel:()=>catalogModel,async completeSimple(_model,_context,opts){
    opts.onProviderStreamEvent({type:'response.failed',response:{usage:{input_tokens:10,output_tokens:2,total_tokens:12}}});
    throw Error('private provider message');
  }};
  await assert.rejects(drawImage({selection:target,runtime},'unused',params,AbortSignal.timeout(1000)),
    error=>error.code==='PROVIDER_ERROR' && error.usage?.totalTokens===12 && !error.message.includes('private'));
});

test('drawing failures report only the allowlisted error code and usage',async()=>{
  const {BridgeError}=await import('../../bin/bridge/protocol.js');
  const events=[];
  let code='DRAW_SIZE';
  const model=new ModelRouter(config,'deepseek',{'openai-codex':{
    async generate(){throw new BridgeError(code,'private credentials and prompt',usage);},
  }},event=>events.push(event),target);
  const draw=()=>model.drawingProvider().generate({groupId:'test',prompt:'private brief'},new AbortController().signal);
  await assert.rejects(draw(),{code:'DRAW_SIZE'});
  code='untrusted-user-content';
  await assert.rejects(draw());
  assert.deepEqual(events.map(e=>e.drawError),['DRAW_SIZE','DRAW_FAILED']);
  assert.equal(events[0].usage,usage);
  assert.doesNotMatch(JSON.stringify(events),/private|untrusted-user-content/);
});

test('Pi drawing uses the configured drawing role and reports usage separately from chat',async()=>{
  const meter=new UsageMeter();
  const providers={'openai-codex':{async generate(model,prompt,reference){
    assert.equal(model,target.model);
    assert.equal(prompt,'orange kitten');
    assert.equal(reference,png);
    return {image:generated,usage};
  }}};
  const router=new ModelRouter(config,'deepseek',providers,e=>meter.record(e),{
    ...target,model:'other',imageGeneration:undefined,agents:{draw:target},
  });
  assert.equal(await router.drawingProvider().generate({prompt:'orange kitten',referenceImage:png},AbortSignal.timeout(500)),generated);
  const {session}=meter.snapshot();
  assert.equal(session.draw.totalTokens,158);
  assert.equal(session.chat.calls,0);
  assert.equal(session.draw.rows[0].model,target.model);
  assert.equal(new ModelRouter(config,'deepseek',providers).drawingProvider(),undefined);
});

function chat({decide,observe=false,failAck=false}={}){
  const sent=[],jobs=[],requests=[],tasks=[];
  let main=0;
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    const input=JSON.parse(r.content);
    requests.push({role:r.role,input});
    if(r.role==='interest')return {text:JSON.stringify({reply:true,needRag:false,reason:'直接请求'})};
    if(input.stage){
      assert.equal(input.stage,'finished');
      assert.deepEqual(r.drawing,generated);
      assert.match(r.system,/description/);
      return {text:'{"text":"画好了！","description":"灰猫戴着蓝色帽子"}'};
    }
    return modelReply(decide(input,++main));
  }}});
  const bot=new Harness({...config,directWindowMs:0},{models,gateOnly:()=>observe?'readonly':undefined,onTask:t=>tasks.push(t),
    output:{async send(r){if(failAck)throw Error('not sent');sent.push(r);return {id:'sent-'+sent.length};}},
    draw:{codex:{supportsReference:true,async generate(job){jobs.push(job);return generated;}},
      endpoints:new Map([['anima',{generate(){assert.fail('named model selected');}}]])}});
  const receive=(id,text,access,extra={})=>bot.receive({id,groupId:'room',userId:'u'+id,text,...extra},undefined,access);
  return {bot,sent,jobs,requests,tasks,receive};
}
const draw=(source=0,mode='generate')=>({text:'我来画！',draw:{source,mode,prompt:'戴帽子的小猫'}});

test('an aggregated delegation targets the selected speaker, quotes the same source twice and never submits an invalid retry',async()=>{
  const {bot,sent,jobs,requests,receive}=chat({decide:(data,i)=>i===1?draw(12):i===2?draw():{text:'知道啦'}});
  receive('1','帮我画只小猫',{reference:'ref1'});
  receive('2','天气还行',{reference:'ref2'});
  await bot.flush();
  assert.equal(jobs.length,1);
  assert.deepEqual(jobs[0],{messageId:'1',groupId:'room',userId:'u1',prompt:'戴帽子的小猫'});
  assert.deepEqual(sent.map(r=>[r.replyToId,r.sequence,r.reference]),[['1',1,'ref1'],['1',2,'ref1']]);
  assert.equal(sent[0].segments[0].text,'我来画！');
  assert.equal(sent[1].segments[1].data,generated);
  assert.deepEqual(requests.map(r=>r.role),['interest','main','main','main']);
  assert.ok(requests[2].input.outputRetry);
  assert.equal(receive('1','帮我画只小猫').status,'duplicate');
  receive('3','谢谢');
  await bot.flush();
  assert.equal(sent[1].segments[0].text,'画好了！');
  assert.doesNotMatch(JSON.stringify(sent),/灰猫/);
  for(const turn of requests.slice(-2)){
    const mine=turn.input.messages.filter(m=>m.isSelf);
    assert.deepEqual(mine.map(m=>m.text),['我来画！','画好了！ 〔图片〕']);
    assert.equal(mine[1].replyToId,'1');
    assert.equal(mine[1].attachments[0].description,'灰猫戴着蓝色帽子');
    assert.deepEqual(turn.input.triggerIds,['3']);
    assert.doesNotMatch(JSON.stringify(turn.input),/戴帽子的小猫|base64|Buffer/);
  }
  assert.equal(jobs.length,1);
});

test('mentions and edits do not bypass source, delivery, read-only or registration checks',async()=>{
  for(const [opts,access,extra] of [
    [{observe:true},{loadReference:async()=>png},{}],
    [{failAck:true},{loadReference:async()=>png},{}],
    [{},{referenceKind:'multiple'},{}],
    [{},undefined,{}],
    [{},undefined,{clipped:true}],
    [{decide:()=>({...draw(),draw:{...draw().draw,model:'anima'}})},undefined,{}],
    [{decide:()=>draw()},undefined,{text:'〔引用消息〕',embedded:[{kind:'quote',path:'1',text:'帮我画图'}]}],
  ]){
    const {bot,jobs,receive,sent}=chat({decide:()=>draw(0,'edit'),...opts});
    receive('1','改成红色',access,{mentionedBot:true,...extra});
    await bot.flush();
    assert.deepEqual(jobs,[]);
    assert.ok(!sent.some(s=>s.segments[0].text==='我来画！'));
  }
});

test('draw diagnostics distinguish missing tool, incomplete, failed and malformed events without recording response text',async t=>{
  const dir=mkdtempSync(fileURLToPath(new URL('../../tmp/pi-worker-',import.meta.url)));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const item=(status,result)=>({type:'response.output_item.done',item:{type:'image_generation_call',status,result}});
  for(const [event,code] of [
    [undefined,'DRAW_TEXT_ONLY'],
    [{type:'response.image_generation_call.in_progress'},'DRAW_INCOMPLETE'],
    [item('failed'),'DRAW_TOOL_FAILED'],
    [item('completed'),'DRAW_EMPTY_RESULT'],
    [item('completed','not an image'),'DRAW_FORMAT'],
    [{type:'response.refusal.done'},'DRAW_REFUSED'],
  ]){
    const runtime={getModel:()=>catalogModel,async completeSimple(model,context,opts){
      if(event)opts.onProviderStreamEvent(event);
      return {usage,stopReason:'stop',content:[{type:'text',text:'secret'}]};
    }};
    await assert.rejects(drawImage({selection:target,runtime},dir,params,AbortSignal.timeout(5000)),err=>{
      assert.equal(err.code,code);
      assert.equal(err.usage.totalTokens,usage.totalTokens);
      assert.doesNotMatch(String(err),/secret/);
      return true;
    });
  }
});

test('delegated edits wait for confirmed receipt then load in the background and never generate without a reference',
  {timeout:3000},async()=>{
  const {bot,jobs,receive,sent}=chat({decide:(_,i)=>i===1?draw(0,'edit'):{text:'还在呢'}});
  const hold=Promise.withResolvers();
  const loaded=Promise.withResolvers();
  receive('1','把图改成红色',{referenceKind:'current',loadReference:async()=>{
    loaded.resolve(sent[0]?.sequence);
    return hold.promise;
  }},{mentionedBot:true});
  assert.equal(await loaded.promise,1);
  receive('2','还在吗',undefined,{mentionedBot:true});
  await bot.scheduler.idle();
  assert.equal(sent[1].replyToId,'2');
  hold.resolve(undefined);
  await bot.flush();
  assert.deepEqual(jobs,[]);
  assert.equal(sent[2].sequence,2);
  assert.match(sent[2].segments[0].text,/引用的原图/);
});

test('an oversized RGBA PNG is actually compressed by the upload subprocess',async t=>{
  let large;
  try {
    large=execFileSync('ffmpeg',['-v','error','-f','rawvideo','-pixel_format','rgba','-video_size','1440x1080',
      '-i','pipe:0','-threads','1','-frames:v','1','-compression_level','0','-c:v','png','-f','image2pipe','pipe:1'],
      {input:Buffer.alloc(1440*1080*4,127),maxBuffer:8*1024*1024,timeout:8000});
  } catch(err){
    if(err.code!=='ENOENT')throw err;
    return t.skip('ffmpeg unavailable');
  }
  assert.ok(large.length>=5*1024*1024);
  const fitted=await fitUpload(large,AbortSignal.timeout(8000));
  assert.ok(fitted.length<5*1024*1024);
  assert.equal(fitted.readUInt32BE(16),1100);
  assert.equal(fitted.readUInt32BE(20),825);
  assert.equal(fitted[25],6);
});

test('real PiProvider draw worker isolates input and output and removes the directory on success and failure',
  {timeout:15000},async t=>{
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const dir=mkdtempSync(root+'tmp/offline-draw-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const settings=join(dir,'settings.mjs');
  writeFileSync(settings,`
    import {writeFileSync} from 'node:fs';
    const selection=${JSON.stringify(target)};
    const runtime={
      getModel:()=>(${JSON.stringify(catalogModel)}),
      async settleCredentialWrites(){},
      async completeSimple(model,context,options){
        const [prompt,image]=context.messages[0].content;
        if(!process.argv.includes('--draw-worker')||image.data!==${JSON.stringify(png.toString('base64'))})
          throw Error('expected isolated edit');
        writeFileSync(${JSON.stringify(join(dir,'called'))},process.argv[process.argv.indexOf('--image-cache')+1]);
        if(prompt.text==='valid'){
          const item={type:'image_generation_call',status:'completed',action:'edit',result:${JSON.stringify(generated.toString('base64'))}};
          options.onProviderStreamEvent({type:'response.output_item.done',item});
        }
        return {usage:${JSON.stringify(usage)},content:[],stopReason:'stop'};
      }
    };
    export const loadPiSettings=async()=>({selection,runtime});
  `);
  const preload=join(dir,'offline.mjs');
  writeFileSync(preload,`
    import {registerHooks} from 'node:module';
    import {pathToFileURL} from 'node:url';
    registerHooks({resolve(specifier,context,next){
      if(specifier==='./pi-settings.js')return {shortCircuit:true,url:pathToFileURL(${JSON.stringify(settings)}).href};
      return next(specifier,context);
    }});
  `);
  const env={NODE_OPTIONS:'--import='+preload,PI_OFFLINE:'1',PI_CODING_AGENT_DIR:dir,POT_PI_BRIDGE:root+'bin/bridge/bridge.js'};
  const old={...process.env};
  let pi;
  try{
    Object.assign(process.env,env);
    pi=new PiProvider('pi');
    assert.ok((await pi.selection()).imageGeneration);
    for(const prompt of ['valid','missing']){
      const task=pi.generate(target.model,prompt,png,AbortSignal.timeout(5000));
      if(prompt==='valid')assert.deepEqual((await task).image,generated);
      else await assert.rejects(task,{code:'DRAW_NO_IMAGE'});
      const worker=readFileSync(join(dir,'called'),'utf8');
      assert.ok(worker.startsWith(root+'tmp/pi-draw-'));
      assert.equal(existsSync(worker),false);
      rmSync(join(dir,'called'));
    }
  }finally{
    for(const key of Object.keys(env))if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];
    await pi?.close();
  }
});
