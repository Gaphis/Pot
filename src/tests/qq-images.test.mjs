import {modelReply} from './tool-fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, mkdtempSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as tick } from 'node:timers/promises';
import { ImageSummaries } from '../../bin/admin/image-summaries.js';
import { ImageCache } from '../../bin/admin/images.js';
import { Harness } from '../../bin/harness/harness.js';
import { Controller } from '../../bin/admin/controller.js';
import { QQGateway, translate } from '../../bin/plugin/qq/gateway.js';
import { imageUrl,downloadImage } from '../../bin/plugin/qq/images.js';
import { readImage, imageLimit, imageType, fingerprint } from '../../bin/bridge/image-file.js';
import { requestSchema } from '../../bin/bridge/protocol.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { PiProvider } from '../../bin/harness/pi-provider.js';
import { loadConfig } from '../../bin/harness/config.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const config = { ...loadConfig(root + 'config/harness.json'), directWindowMs: 0 };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const url = 'https://multimedia.nt.qq.com.cn/download?rkey=private-test-parameter';
const source = { id:'x',url };
function workspace(t) {
  const dir=mkdtempSync(root+'tmp/image-test-');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function incoming(id, group = 'gate', attachments = [{url,content_type:'image/jpeg'}]) {
  return {id,group_openid:group,timestamp:new Date().toISOString(),author:{member_openid:'u'},attachments};
}

test('QQ routing separates private source URLs from messages, handles quoted images and exposes only voice placeholders',()=>{
  const frame=incoming('A');
  frame.message_type=103;
  frame.msg_elements=[{msg_elements:[{attachments:[{url,content_type:'image/gif'}]}]}];
  const {message,images}=translate('123','GROUP_MESSAGE_CREATE',frame);
  assert.equal(images.length,2);
  assert.equal(images[0].url,url);
  assert.equal(message.attachments[1].quoted,true);
  assert.doesNotMatch(JSON.stringify(message),/private-test-parameter|rkey|https/);
  const voice=incoming('V','gate',[{url,content_type:'voice',voice_wav_url:url,asr_refer_text:'secret'}]);
  const audio=translate('123','GROUP_MESSAGE_CREATE',voice);
  assert.equal(audio.message.attachments[0].description,'语音不支持解析');
  assert.doesNotMatch(JSON.stringify(audio),/secret|private-test/);
  const mixed=translate('123','GROUP_MESSAGE_CREATE',{...voice,content:'hi'});
  assert.deepEqual(mixed.images,[]);
  assert.equal(mixed.message.text,'hi');
  assert.deepEqual(mixed.message.attachments,[{id:'V.0',kind:'voice',description:'语音不支持解析'}]);
  assert.doesNotMatch(JSON.stringify(mixed),/secret|private-test/);
  for(const value of ['http://q.qq.com', 'https://q.qq.com.evil.invalid','https://a:q@q.qq.com','https://127.0.0.1',
    'file:///tmp/q','https://q.qq.com:3443','data:text/plain,test']) assert.throws(()=>imageUrl(value));
  assert.equal(imageUrl('//gchat.qpic.cn/a').protocol,'https:');
  assert.equal(imageUrl(url).href,url);
  assert.equal(imageType(png),"image/png");
  assert.equal(imageType(Buffer.from('<html>not an image</html>')),undefined);
  assert.equal(requestSchema.safeParse({id:'x',method:'complete',params:{...config.profiles.deepseek.main,
    messages:[{role:'user',content:'test'}],imageSha256:'../../some-file'}}).success,false);
});

test('QQ image cache verifies raw bytes, deduplicates parallel requests and persists across restarts',async t=>{
  const dir=workspace(t);
  const seen=[];
  const router = { async describeImage(digest) {
    seen.push(digest);
    assert.deepEqual((await readImage(dir,digest)).bytes,png);
    return {summary:'画面文字',samples:1};
  } };
  const cache = () => new ImageCache(dir,config.imageCache,router, async()=>png);
  const views=[];
  const run=(c,s) => c.enrich({groupId:'test',attachments:[{id:'x'}]},[s],new AbortController().signal,undefined,v=>views.push(v));
  const c=cache();
  await Promise.all([run(c,source),run(c,{...source,url:url+'-second'})]);
  assert.deepEqual(seen,[fingerprint(png)]);
  assert.equal(c.snapshot().reused,1);
  c.close();
  const c2=cache();
  t.after(()=>c2.close());
  await run(c2,source);
  assert.equal(seen.length,1);
  assert.equal(views.at(-1).reused,true);
  assert.equal(views.at(-1).summary,'画面文字');
  for(const file of readdirSync(dir)){
    const path=join(dir,file);
    if(process.platform!=='win32')assert.equal(statSync(path).mode & 0o077,0);
    assert.doesNotMatch(readFileSync(path,'utf8'),/private-test-parameter|rkey/);
  }
  await assert.rejects(downloadImage({...source,size:imageLimit+1},new AbortController().signal),/IMAGE_SIZE/);
  await assert.rejects(readImage(dir,'../bad'));
  writeFileSync(join(dir,fingerprint(png)+'.bin'),Buffer.from('broken'));
  await assert.rejects(c2.read(fingerprint(png)),{code:'IMAGE_UNAVAILABLE'});
});

test('concurrent recognition of the same image cannot share another group’s cancellation', {timeout:4000},async t=>{
  const a=new AbortController(), b=new AbortController(), started=Promise.withResolvers();
  let firstSignal;
  const cache=new ImageCache(workspace(t),config.imageCache,{
    ready:true,
    async describeImage(_digest,signal) {
      if(!firstSignal) {
        firstSignal=signal;
        started.resolve();
        await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)));
      }
      return {summary:'second room',samples:1};
    },
  },async()=>png);
  t.after(()=>{a.abort();cache.close();});
  const run=(groupId,signal)=>cache.enrich({groupId,attachments:[{id:'x',kind:'image'}]},[source],signal,
    undefined,()=>{});
  const first=assert.rejects(run('A',a.signal),{name:'AbortError'});
  await started.promise;
  await run('B',b.signal);
  a.abort();
  await first;
  assert.ok(firstSignal.aborted);
  assert.equal(cache.snapshot().recognized,1);
  assert.equal(cache.snapshot().files,1);
});

test('same-room download and recognition isolate both early and late caller cancellation', {timeout:3000},async t=>{
  const downloaded=Promise.withResolvers(), recognized=Promise.withResolvers(), started=Promise.withResolvers();
  let downloads=0, visions=0, downloadSignal;
  const cache=new ImageCache(workspace(t),config.imageCache,{
    ready:true, async describeImage(_,signal){
      visions++;
      started.resolve(signal);
      return recognized.promise;
    },
  },async(_,signal)=>{downloads++; downloadSignal=signal; return downloaded.promise;});
  t.after(()=>cache.close());
  const m={groupId:'a',attachments:[{id:'x',kind:'image'}]};
  const a=new AbortController(),b=new AbortController(),c=new AbortController();
  const first=cache.original(m,'x',[source],a.signal);
  const other=cache.original(m,'x',undefined,b.signal);
  await tick();
  a.abort();
  await assert.rejects(first,{name:'AbortError'});
  assert.equal(downloadSignal.aborted,false);
  downloaded.resolve(png);
  assert.deepEqual(await other,png);
  assert.equal(downloads,1);
  const run=signal=>cache.enrich(m,[source],signal,undefined,()=>{});
  const vision=run(b.signal);
  const shared=await started.promise;
  const joined=Promise.withResolvers();
  const original=cache.sharedRecognition.bind(cache);
  t.mock.method(cache,'sharedRecognition',(...args)=>{const r=original(...args);joined.resolve();return r;});
  const cancelled=run(c.signal);
  await joined.promise;
  c.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  assert.equal(shared.aborted,false);
  recognized.resolve({summary:'one result',samples:1});
  await vision;
  assert.equal(m.attachments[0].description,'one result');
  assert.equal(visions,1);
});

test('last waiter aborts underlying download and its late completion cannot replace a new request',async t=>{
  const late=Promise.withResolvers();
  let shared;
  const cache=new ImageCache(workspace(t),config.imageCache,{ready:false},async(_,signal)=>{
    if(shared)return png;
    shared=signal;
    return late.promise;
  });
  t.after(()=>cache.close());
  const m={groupId:'test',attachments:[{id:'x',kind:'image'}]};
  const controller=new AbortController();
  const first=cache.original(m,'x',[source],controller.signal);
  await tick();controller.abort();
  await assert.rejects(first,{name:'AbortError'});
  assert.ok(shared.aborted);
  assert.deepEqual(await cache.original(m,'x',[source],AbortSignal.timeout(1000)),png);
  late.resolve(Buffer.concat([png,Buffer.from('late')]));
  await tick();
  assert.equal(cache.snapshot().files,1);
});

test('Pi receives ordered originals in one isolated album call, without a public link or prior messages',async t=>{
  const dir=workspace(t);
  const files = Array.from({length:5},(_,i)=>Buffer.concat([png,Buffer.from([i])]));
  const digests = files.map(fingerprint);
  files.forEach((bytes,i)=>writeFileSync(join(dir,digests[i]+'.bin'),bytes));
  const options = {NODE_OPTIONS:'--import='+new URL('./offline-http.mjs',import.meta.url).href,
    TEST_EXPECTED_IMAGE_HASH:digests.join(','), DEEPSEEK_API_KEY:'', OPENAI_API_KEY:'',
    POT_PI_BRIDGE:root+'bin/bridge/bridge.js'};
  const env={...process.env};
  let pi;
  try {
    Object.assign(process.env,options);
    pi=new PiProvider({deepseek:true,openai:false},dir);
  } finally {
    for(const k of Object.keys(options)) {
      if(env[k]===undefined)delete process.env[k];
      else process.env[k]=env[k];
    }
  }
  t.after(()=>pi.close());
  const ask = imageSha256 => pi.complete({role:'detail',system:'test',content:'compare',
    timeoutMs:5000,signal:AbortSignal.timeout(7000),imageSha256},config.profiles.deepseek.main);
  const album = await ask(digests);
  assert.equal(album.text,'original received');
  assert.equal(album.samples,5);
  for(const invalid of [[],[digests[0]], [...digests,'../../outside'], [...digests,digests[0]],
    Array.from({length:9},(_,i)=>String(i).repeat(64))]) {
    await assert.rejects(ask(invalid), {code:'INVALID_REQUEST'});
  }
  await assert.rejects(ask([digests[0],'a'.repeat(64)]), {code:'IMAGE_UNAVAILABLE'});
});

test('Pi receives the unmodified file in original detail, without a public link or prior messages',async t=>{
  const dir=workspace(t);
  const digest=fingerprint(png);
  writeFileSync(join(dir,digest+'.bin'),png);
  const env={...process.env};
  let pi;
  try {
    process.env.NODE_OPTIONS='--import='+new URL('./offline-http.mjs',import.meta.url).href;
    process.env.TEST_EXPECTED_IMAGE_HASH=digest;
    process.env.DEEPSEEK_API_KEY='';
    process.env.OPENAI_API_KEY='';
    process.env.POT_PI_BRIDGE=root+'bin/bridge/bridge.js';
    pi=new PiProvider({deepseek:true,openai:false},dir);
  } finally {
    for(const k of ['NODE_OPTIONS','TEST_EXPECTED_IMAGE_HASH','DEEPSEEK_API_KEY','OPENAI_API_KEY','POT_PI_BRIDGE']) {
      if(env[k]===undefined) delete process.env[k];
      else process.env[k]=env[k];
    }
  }
  t.after(()=>pi.close());
  const events=[];
  const router=new ModelRouter(config,'deepseek',{deepseek:pi},e=>events.push(e));
  assert.deepEqual(await router.describeImage(digest,new AbortController().signal),{summary:'original received',samples:1});
  assert.equal(events[0].role,'vision');
  assert.equal(events[0].usage.totalTokens,9);
  assert.equal((await router.drawingText('finished','雪山',0,AbortSignal.timeout(5000),png)).text,'已结合成图回复');
  assert.equal(events.at(-1).role,'main');
  assert.deepEqual(readFileSync(join(dir,digest+'.bin')),png);
  rmSync(join(dir,digest+'.bin'));
  assert.equal((await router.drawingText('finished','雪山',0,AbortSignal.timeout(5000),png)).text,'已结合成图回复');
  assert.deepEqual(readdirSync(dir),[]);
  const pending=Promise.withResolvers(), release=Promise.withResolvers();
  let entered=0;
  const original=pi.completeFrame.bind(pi);
  t.mock.method(pi,'completeFrame',async(...args)=>{
    if(++entered===2)pending.resolve();
    await release.promise;
    return original(...args);
  });
  const captions=Array.from({length:2},()=>router.drawingText('finished','雪山',0,AbortSignal.timeout(5000),png));
  await pending.promise;
  assert.equal(readdirSync(dir).filter(f=>f.endsWith('.tmp')).length,2);
  const cache=new ImageCache(dir,config.imageCache,router);
  t.after(()=>cache.close());
  await cache.rememberDrawing(png);
  release.resolve();
  await Promise.all(captions);
  assert.deepEqual(readdirSync(dir),[digest+'.bin']);
  assert.deepEqual((await cache.read(digest)).bytes,png);
  await assert.rejects(router.describeImage('0'.repeat(64),new AbortController().signal),{code:'IMAGE_UNAVAILABLE'});
});

test('a monitored image is described before the gate, never sent, and repeated bytes reuse the same description',async t=>{
  const dir=workspace(t);
  const calls=[], requests=[], sent=[];
  const provider={async complete(req) {
    requests.push(req);
    if(req.role==='vision')return {text:'一杯手冲咖啡', usage:{input:9,output:2}};
    if(req.role==='interest')return {text:'{"reply":true,"needRag":false,"reason":"感兴趣","interestScore":9}', usage:{input:7,output:1}};
    return {text:'{"text":"知道了"}',usage:{input:5,output:1}};
  }};
  const models=new ModelRouter(config,'deepseek',{deepseek:provider});
  const cache=new ImageCache(join(dir,'images'),config.imageCache,models,async s=>{calls.push(s.url);return png;});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Test');});
  t.mock.method(QQGateway.prototype,'send',async reply=>sent.push(reply.groupId));
  const panel=new Controller(config,join(dir,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,cache);
  t.after(async()=>{await panel.disconnect();cache.close();});
  await panel.action('qq-connect',{appId:'123',appSecret:'local-test-only'});
  await panel.action('qq-access',{groups:['normal'],gateGroups:['gate'],friends:[]});
  const push=(id,group)=>{
    const {peer,message,images}=translate('123','GROUP_AT_MESSAGE_CREATE',incoming(id,group));
    hooks.receive(peer,message,images);
  };
  push('a','gate');
  await panel.action('send-mode',{enabled:true});
  push('b','gate');
  push('c','stranger');
  await tick();
  assert.equal(calls.length,0);
  await panel.action('gate-mode',{enabled:true});
  push('d','gate');
  push('d','gate');
  push('e','gate');
  await panel.live.flush();
  assert.equal(calls.length,2);
  assert.deepEqual(requests.map(r=>r.role),['vision','interest','interest']);
  assert.equal(requests[0].imageSha256,fingerprint(png));
  assert.equal(JSON.parse(requests[1].content).messages[0].attachments[0].description,'一杯手冲咖啡');
  assert.equal(JSON.parse(requests[2].content).messages.length,2);
  assert.deepEqual(sent,[]);
  const state=panel.snapshot();
  assert.equal(state.usage.session.totalTokens,27);
  assert.deepEqual(state.usage.session.rows.map(r=>r.role),['vision','interest']);
  assert.equal(state.images.reused,1);
  assert.equal(state.counts.sent,0);
  assert.doesNotMatch(JSON.stringify(state)+JSON.stringify(requests),/private-test-parameter|rkey|base64,/);
  assert.deepEqual((await panel.readImage(fingerprint(png))).bytes,png);
  push('f','normal');
  await panel.live.flush();
  assert.equal(requests.at(-1).role,'main');
  assert.equal(JSON.parse(requests.at(-1).content).messages.at(-1).attachments[0].description,'一杯手冲咖啡');
  assert.deepEqual(sent,['qq:123:group:normal']);
  assert.equal(panel.snapshot().images.recognized,1);
  await panel.action('clear',{channel:'live'});
  assert.equal(await panel.readImage(fingerprint(png)),undefined);
});

test('legacy maxFiles no longer evicts live originals, and failed or cancelled downloads never call vision',async t=>{
  const dir=workspace(t);
  const second=Buffer.concat([png,Buffer.of(0)]);
  const cache=new ImageCache(dir,{...config.imageCache,maxFiles:1},{ready:true,async describeImage(){return {summary:'photo',samples:1};}},
    async ({url})=>{ if(url==='bad')throw Error('sensitive');return url==='first'?png:second;});
  t.after(()=>cache.close());
  const views=[];
  const run=(url,signal=new AbortController().signal)=>cache.enrich({groupId:'test',attachments:[{id:'x'}]},[{id:'x',url}],signal,undefined,x=>views.push(x));
  await run('first');
  await run('second');
  assert.equal(cache.snapshot().files,2);
  assert.deepEqual((await cache.read(fingerprint(png))).bytes,png);
  await run('bad');
  assert.doesNotMatch(views.at(-1).summary,/sensitive/);
  assert.equal(cache.snapshot().failed,1);
  await assert.rejects(run('first',AbortSignal.abort()));
  assert.equal(cache.snapshot().recognized,2);
});

test('recognition reuses a fixed request prefix across distinct images and never replays captions, media or chat', async t=>{
  const dir=workspace(t);
  const seen=[];
  const router=new ModelRouter(config,'deepseek',{deepseek:{async complete(request) {
    seen.push(request);
    return {text:'secret OCR result '+seen.length};
  }}});
  const create=()=>new ImageCache(dir,config.imageCache,router,async source=>Buffer.concat([png,Buffer.from(source.id)]));
  const run=async(c,id,groupId)=>{
    const message={groupId, text:'private chat', attachments:[{id,kind:'image/png'}]};
    await c.enrich(message,[{id,url}],new AbortController().signal,undefined,()=>{});
    return message.attachments[0].description;
  };
  const first=create();
  for(let i=0;i<40;i++) assert.equal(await run(first,String(i),'A'),'secret OCR result '+(i+1));
  assert.equal(await run(first,'0','A'),'secret OCR result 1');
  assert.equal(await run(first,'new','B'),'secret OCR result 41');
  assert.equal(seen.length,41);
  assert.equal(new Set(seen.map(r=>r.system)).size,1);
  assert.equal(new Set(seen.map(r=>r.content)).size,1);
  assert.equal(new Set(seen.map(r=>r.imageSha256)).size,41);
  assert.doesNotMatch(JSON.stringify(seen),/secret OCR|private chat|private-test-parameter|rkey/);
  assert.deepEqual(first.snapshot().contexts.map(c=>c.records),[40,1]);
  first.close();
  const next=create();
  t.after(()=>next.close());
  assert.deepEqual(next.snapshot().contexts.map(c=>c.records).sort((a,b)=>a-b),[1,40]);
  assert.equal(await run(next,'0','A'),'secret OCR result 1');
  assert.equal(seen.length,41);
});

test('recognition memory keys are scoped by modality and old observations never enter the image prompt',async()=>{
  const {RecognitionContext}=await import('../../bin/harness/recognition.js');
  const a=new RecognitionContext(), b=new RecognitionContext();
  const prompts=[];
  const router=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    prompts.push([req.system,req.content]);return {text:'图像摘要'};
  }}});
  const describe=()=>router.describeImage('a'.repeat(64),AbortSignal.timeout(1000),undefined,a);
  await describe();
  a.remember('image','same','image label');
  a.remember('audio','same','audio label');
  assert.equal(a.recall('image','same'),'image label');
  assert.equal(a.recall('audio','same'),'audio label');
  assert.equal(b.recall('image','same'),undefined);
  await describe();
  assert.deepEqual(prompts[1],prompts[0]);
  assert.doesNotMatch(JSON.stringify(prompts),/image label|audio label/);
  a.forget('image','same');
  assert.equal(a.recall('image','same'),undefined);
  assert.equal(a.recall('audio','same'),'audio label');
});

test('the live QQ sticker wrapper becomes readable without dropping images or leaking ext into the gate',()=>{
  const ext = text => Buffer.from(JSON.stringify({text})).toString('base64');
  const tag = (text,id='0') => '<faceType=6,faceId="'+id+'",ext="'+ext(text)+'">';
  const normal=translate('123','GROUP_MESSAGE_CREATE',{...incoming('s'),content:tag('')});
  assert.equal(normal.message.text,'〔表情包〕');
  assert.equal(normal.message.sticker,true);
  const named=translate('123','GROUP_MESSAGE_CREATE',{...incoming('named'),content:tag('[大哭]','44')});
  assert.equal(named.message.text,'〔表情：大哭〕');
  assert.equal(named.message.sticker,true);
  assert.equal(named.message.noRepeat,undefined);
  assert.equal(normal.images.length,1);
  assert.equal(normal.images[0].id,normal.message.attachments[0].id);
  const mixed=translate('123','GROUP_MESSAGE_CREATE',{...incoming('f','gate',[]),
    content:'真的'+tag('[捂脸]','44')+'😄[<face,id=78/>]<faceType=4,faceId="33",ext="invalid">'});
  assert.equal(mixed.message.text,'真的〔表情：捂脸〕😄〔QQ表情 #78〕〔QQ表情 #33〕');
  const malformed=translate('123','GROUP_MESSAGE_CREATE',{...incoming('t','gate',[]),content:tag('')+tag('x'.repeat(12000))});
  assert.doesNotMatch(malformed.message.text,/faceId|ext=|faceType/);
  assert.equal(malformed.message.text,'〔QQ表情〕〔QQ表情〕');
});

function gif(frames) {
  // 1x1 GIF89a with two palette entries, one data sub-block per frame.
  return Buffer.from('47494638396101000100800000000000ffffff' +
    '21f904000a0000002c0000000001000100000202440100'.repeat(frames) + '3b','hex');
}

test('GIF scanner handles truncation and sub-blocks, keeps the final frame and limits sampling to four', async()=>{
  const { gifInfo }=await import('../../bin/bridge/image-file.js');
  const { motionFrames, sampleIndices }=await import('../../bin/bridge/gif.js');
  assert.equal(gifInfo(png),undefined);
  assert.equal(gifInfo(gif(3).subarray(0,-5)),undefined);
  assert.deepEqual(gifInfo(gif(56)),{frames:56,width:1,height:1});
  assert.deepEqual(sampleIndices(56),[14,28,41,55]);
  assert.deepEqual(sampleIndices(1),[]);
  assert.deepEqual(sampleIndices(3),[1,2]);
  const signal = new AbortController().signal;
  assert.deepEqual(await motionFrames(gif(1),signal),[]);
  assert.deepEqual(await motionFrames(gif(1201),signal),[]);
  await assert.rejects(motionFrames(gif(4),AbortSignal.abort()));
});

test('FFmpeg samples are lossless PNGs at the original frame dimensions', async t=>{
  const {spawnSync}=await import('node:child_process');
  if(spawnSync('ffmpeg',['-version']).status!==0) return t.skip('FFmpeg unavailable');
  const {motionFrames}=await import('../../bin/bridge/gif.js');
  const frames=await motionFrames(gif(6),new AbortController().signal);
  assert.equal(frames.length,4);
  for(const frame of frames) {
    assert.equal(imageType(frame),'image/png');
    assert.deepEqual([frame.readUInt32BE(16),frame.readUInt32BE(20)],[1,1]);
  }
});

test('v1 captions are re-evaluated for stickers on demand and v2 survives restart without extending original retention',async t=>{
  const dir=workspace(t),digest=fingerprint(png);
  const file=join(dir,digest+'.bin'),meta=join(dir,digest+'.json');
  writeFileSync(file,png);
  const originalTime=statSync(file).mtimeMs;
  writeFileSync(meta,JSON.stringify({version:'deepseek-flash/original/v1',digest,summary:'旧摘要',samples:1}));
  const calls=[],collected=[];
  const sticker={reusable:true,mood:'无语',scene:'听到离谱的事情'};
  const models=new ModelRouter({...config,outputRetries:1},'deepseek',{deepseek:{async complete(req,target){
    calls.push({role:req.role,image:req.imageSha256,tokens:target.maxTokens,content:req.content});
    if (calls.length===1) return {text:'{"summary":"残缺内容","sticker":{'};
    return {text:'识别结果如下。\n'+JSON.stringify({summary:'小猫扶额',sticker})+'\n以上。'};
  }}});
  assert.match(models.visionCacheVersion,/original\/v2/);
  for (const reused of [false,true]) {
    const cache=new ImageCache(dir,config.imageCache,models,async()=>png);
    try {
      assert.equal(calls.length,reused?2:0);
      const message={groupId:'group1',attachments:[{id:'x'}]};
      const views=[];
      await cache.enrich(message,[source],AbortSignal.timeout(2000),undefined,v=>views.push(v),
        (_,result)=>collected.push(result));
      assert.equal(views[0].reused,reused);
      assert.equal(message.attachments[0].description,'小猫扶额');
      assert.deepEqual(cache.cachedSticker('group1',png),{summary:'小猫扶额',sticker});
      assert.equal(statSync(file).mtimeMs,originalTime);
    } finally {cache.close();}
  }
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.tokens>=384 && c.image===digest && c.role==='vision'));
  assert.match(calls[1].content,/完整 JSON/);
  assert.doesNotMatch(calls[1].content,/残缺内容/);
  assert.deepEqual(collected,[{summary:'小猫扶额',sticker},{summary:'小猫扶额',sticker}]);
  const saved=JSON.parse(readFileSync(meta,'utf8'));
  assert.equal(saved.version,models.visionCacheVersion);
  assert.equal(saved.summary,'小猫扶额');
  assert.deepEqual(saved.sticker,sticker);
});

test('malformed vision JSON exhausts output retries without caching or publishing a caption',async t=>{
  const dir=workspace(t),digest=fingerprint(png);
  const calls=[],views=[],learned=[];
  const models=new ModelRouter({...config,outputRetries:1},'deepseek',{deepseek:{async complete(req){
    calls.push(req);
    return {text:calls.length===1 ? '{"summary":"半截' : '{"summary":null}'};
  }}});
  const cache=new ImageCache(dir,config.imageCache,models,async()=>png);
  t.after(()=>cache.close());
  const message={groupId:'group1',attachments:[{id:'x'}]};
  await cache.enrich(message,[source],AbortSignal.timeout(2000),undefined,v=>views.push(v),
    (_,result)=>learned.push(result));
  assert.equal(calls.length,2);
  assert.match(views[0].summary,/INVALID_MODEL_OUTPUT/);
  assert.equal(message.attachments[0].description,undefined);
  assert.equal(cache.cachedDrawing('group1',png),undefined);
  assert.deepEqual(learned,[]);
  assert.deepEqual(readdirSync(dir),[digest+'.bin']);
});

test('old GIF descriptions upgrade once and reuse the result after restarting', async t=>{
  const dir=workspace(t);
  const bytes=gif(56), digest=fingerprint(bytes);
  const {recognitionScope}=await import('../../bin/harness/recognition.js');
  writeFileSync(join(dir,digest+'.bin'),bytes);
  writeFileSync(join(dir,digest+'.json'),JSON.stringify({digest,version:'deepseek-flash/original/v2',
    scope:recognitionScope('group1'),summary:'old still'}));
  let calls=0;
  const router={ready:true, async describeImage(){ calls++;return {summary:'new movement',samples:5}; }};
  for (const reused of [false,true]) {
    const cache=new ImageCache(dir,config.imageCache,router,async()=>bytes);
    const message={groupId:'group1',attachments:[{id:'a',kind:'image/gif'}]};
    const views=[];
    await cache.enrich(message,[{id:'a',url}],new AbortController().signal,undefined,v=>views.push(v));
    cache.close();
    assert.deepEqual(views,[{digest,summary:'new movement',frames:56,samples:5,reused}]);
    assert.equal(message.attachments[0].description,'new movement');
    assert.equal(calls,1);
  }
});

test('Main reuses a scoped drawing description and the quoted output wins over its reference image',async t=>{
  const { ImagePreparation } = await import('../../bin/harness/chat/image-preparation.js');
  const { Conversations } = await import('../../bin/harness/chat/conversations.js');
  const { messageSchema } = await import('../../bin/harness/contracts.js');
  const models = new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    assert.equal(r.role,'main');
    assert.equal(r.drawing,undefined);
    assert.equal(JSON.parse(r.content).description,'蓝色的天空');
    return {text:'{"text":"画好了！","description":"没有看到的东西"}'};
  }}});
  const cache=new ImageCache(workspace(t),config.imageCache,models,async()=>png);
  t.after(()=>cache.close());
  const history=new Conversations('bot',{});
  const prepare=new ImagePreparation(history);
  const source=messageSchema.parse({groupId:'room',id:'source',userId:'alice',text:'改图',
    attachments:[{id:'in',kind:'image'}]});
  history.append(source);
  const reply=history.delivered('room',history.admit(source,[source]),{id:'out'},'画好啦','source',
    [{kind:'image',id:'drawing',description:'蓝色的天空'}]);
  assert.equal(await cache.bindDrawing(reply,png),undefined);
  assert.equal(cache.cachedDrawing('other',png),undefined);
  const cached=cache.cachedDrawing('room',png);
  const caption=await models.drawingText('finished','天空',0,AbortSignal.timeout(500),png,'room',cached);
  assert.deepEqual(caption,{text:'画好了！',description:'蓝色的天空'});
  assert.equal(prepare.imageParent({...source,id:'ask',replyToId:'out',quoteSourceId:'source'}),reply);
  assert.deepEqual(await cache.original(reply,'drawing',undefined,AbortSignal.timeout(500)),png);
  t.mock.method(models,'roleReady',()=>false);
  const reupload = async groupId => {
    const copy = {groupId,attachments:[{id:'x',kind:'image'}]};
    await cache.enrich(copy,[{id:'x',url}],AbortSignal.timeout(500),undefined,()=>{});
    return copy.attachments[0].description;
  };
  assert.equal(await reupload('room'),'蓝色的天空');
  assert.equal(await reupload('other'),undefined);
  assert.equal(cache.snapshot().reused,1);
});

test('a missing drawing description is filled silently after delivery in all three timelines', {timeout:3000},async t=>{
  const sent=[], started=Promise.withResolvers(), finish=Promise.withResolvers();
  let calls=0;
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    if(r.role==='vision'){
      ++calls;
      started.resolve();
      await finish.promise;
      return {text:'画面里有一只白猫'};
    }
    const data=JSON.parse(r.content);
    if(r.role==='interest')return {text:JSON.stringify({reply:data.triggerIds[0]==='ask',needRag:false,reason:'直接请求'})};
    if(data.stage)return {text:'{"text":"看看这张"}'};
    return modelReply({text:'我来画',draw:{source:0,mode:'generate',prompt:'猫'}});
  }}});
  const cache=new ImageCache(workspace(t),config.imageCache,models);
  t.after(()=>cache.close());
  const bot=new Harness(config,{models,drawingImages:cache,
    draw:{codex:{async generate(){return png;}}},
    output:{async send(r){sent.push(r);return {id:'sent-'+sent.length};}}});
  const msg=id=>({id,groupId:'room',userId:'alice',text:id});
  bot.receive(msg('ask'));
  const work=bot.flush();
  await started.promise;
  assert.equal(sent.length,2);
  assert.equal(sent[1].segments[0].text,'看看这张');
  bot.receive({...msg('next'),explicit:true});
  await bot.scheduler.idle();
  finish.resolve();
  await work;
  assert.equal(calls,1);
  for(const histories of [bot.gateHistories,bot.mainHistories]){
    const rows=histories.get('room').snapshot().rows.map(s=>JSON.parse(s));
    const image=rows.filter(m=>m.id==='sent-2');
    assert.equal(image.length,1);
    assert.equal(image[0].attachments[0].description,'画面里有一只白猫');
  }
  assert.equal(cache.cachedDrawing('room',png),'画面里有一只白猫');
});

test('QQ edits bind the current original or quoted drawing without registration, never a photo from another room',async t=>{
  const {references}=await import('../../bin/plugin/qq/references.js');
  const dir=workspace(t),generated=Buffer.concat([png,Buffer.from('drawing')]);
  const jobs=[],sent=[],downloads=[],options=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    assert.doesNotMatch(req.content,/private-test-parameter|rkey=|base64,/);
    if(req.role==='vision')return {text:'海报'};
    if(req.role==='interest')return {text:'{"reply":true,"needRag":false,"reason":"直接请求"}'};
    const input=JSON.parse(req.content);
    if(input.stage)return {text:'{"text":"收到"}'};
    options.push(input.drawOptions);
    return modelReply({text:'好呀',draw:{source:0,mode:'edit',prompt:'换成蓝天'}});
  }}});
  const cache=new ImageCache(join(dir,'images'),config.imageCache,models,async s=>{downloads.push(s.id);return png;});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Test');});
  t.mock.method(QQGateway.prototype,'send',async reply=>{
    sent.push(reply);
    const id='sent-'+sent.length;
    return {id,reference:references([],id).parent};
  });
  const codex={supportsReference:true,async generate(job){jobs.push(job);return generated;}};
  const panel=new Controller(config,join(dir,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,cache,false,undefined,{codex});
  t.after(async()=>{await panel.shutdown();cache.close();});
  await panel.action('qq-connect',{appId:'123',appSecret:'local-test-only'});
  await panel.action('qq-access',{groups:['normal','other'],gateGroups:[],friends:[]});
  await panel.action('send-mode',{enabled:true});
  async function push(id,content,extra={},room='normal'){
    const event=translate('123','GROUP_MESSAGE_CREATE',{...incoming(id,room,[]),content,...extra});
    hooks.receive(event.peer,event.message,event.images,event.sender);
    await panel.live.flush();
  }
  const scene=(id,parent)=>({message_scene:{ext:['msg_idx='+id,...(parent?['ref_msg_idx='+parent]:[])]}});
  const photo={url,content_type:'image/png'};
  await push('with-photo','帮我改成蓝天',{attachments:[photo],...scene('idx1')});
  assert.deepEqual(options[0],[{source:0,reference:'current'}]);
  assert.deepEqual(jobs[0].referenceImage,png);
  assert.equal(sent[0].reference,'idx1');
  assert.equal(downloads.length,1);
  await push('edit','再改成蓝天',scene('idx2','sent-2'));
  assert.deepEqual(options[1],[{source:0,reference:'quote'}]);
  assert.deepEqual(jobs[1].referenceImage,generated);
  assert.equal(sent[2].reference,'idx2');
  await push('quoted','/draw 帮我换背景',scene('idx3','idx1'));
  assert.deepEqual(jobs[2].referenceImage,png);
  assert.equal(downloads.length,1);
  await push('foreign','帮我改图',scene('idx4','sent-2'),'other');
  assert.deepEqual(options.at(-1),[{source:0,reference:'missing'}]);
  assert.equal(sent.at(-1).replyToId,'foreign');
  assert.match(sent.at(-1).segments[0].text,/原图/);
  assert.equal(downloads.length,1);
  await push('ambiguous','帮我改图',{attachments:[photo,{...photo,url:url+'-2'}]});
  assert.deepEqual(options.at(-1),[{source:0,reference:'multiple'}]);
  assert.equal(sent.at(-1).replyToId,'ambiguous');
  assert.match(sent.at(-1).segments[0].text,/一张/);
  await push('many','/draw 变成蓝色',{attachments:[photo,{...photo,url:url+'-2'}]});
  assert.match(sent.at(-1).segments[0].text,/一张/);
  assert.equal(jobs.length,3);
  assert.equal(downloads.length,3); // Only the three attached images were fetched.
  assert.doesNotMatch(JSON.stringify(panel.snapshot()),/private-test-parameter|rkey=|base64,/);
});

test('SnapRef resolves only the quoted QQ original, including a pending image and a confirmed bot drawing',async t=>{
  const {references}=await import('../../bin/plugin/qq/references.js');
  const dir=workspace(t),generated=Buffer.concat([png,Buffer.from('generated')]);
  const calls=[],downloads=[],jobs=[],sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    calls.push(req.role);
    if(req.role==='vision')return {text:'雪景插画',usage:{input:1,output:1}};
    return {text:'{"reply":false,"needRag":false,"reason":"skip"}',usage:{input:1,output:1}};
  }}});
  const cache=new ImageCache(join(dir,'images'),config.imageCache,models,async s=>{downloads.push(s.id);return png;});
  const endpoint={supportsReference:true,async generate(job){jobs.push(job);return generated;}};
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Test');});
  t.mock.method(QQGateway.prototype,'send',async reply=>{
    sent.push(reply);
    const id='out'+sent.length;
    return {id,reference:references([],id).parent};
  });
  const panel=new Controller(config,join(dir,'admin.local.json'),models,true,'ws://127.0.0.1:6700',false,cache,false,undefined,
    {endpoints:new Map([['anima',endpoint],['krea2',{...endpoint,supportsReference:false}]])});
  t.after(async()=>{await panel.disconnect();cache.close();});
  await panel.action('qq-connect',{appId:'123',appSecret:'local-test-only'});
  await panel.action('qq-access',{groups:['normal','other'],gateGroups:[],friends:[]});
  await panel.action('send-mode',{enabled:true});
  const token='fixture-registration-only-0123456789';
  await panel.action('draw-token-add',{token});
  function push(id,content,extra={},group='normal'){
    const {peer,message,images,sender}=translate('123','GROUP_MESSAGE_CREATE',{...incoming(id,group,[]),content,...extra});
    hooks.receive(peer,message,images,sender);
  }
  const quoted=(idx,include=false)=>({message_type:103,msg_elements:[{msg_idx:idx,
    attachments:include?[{url,content_type:'image/png'}]:[]}]});
  const command='/draw #anima 1024x1024 reading';
  push('unauthorized',command,quoted('missing',true));
  push('auth','/draw auth '+token);
  await panel.live.flush();
  assert.equal(downloads.length,0);
  assert.equal(jobs.length,0);
  push('inline',command,quoted('inline-ref',true));
  await panel.live.flush();
  assert.deepEqual(jobs[0].referenceImage,png);
  assert.equal(jobs[0].prompt,'1024x1024 reading');
  const botIdx='out'+sent.length;
  push('bot',command,quoted(botIdx));
  await panel.live.flush();
  assert.deepEqual(jobs[1].referenceImage,generated);
  push('foreign',command,quoted(botIdx),'other');
  await panel.live.flush();
  assert.match(sent.at(-1).segments[0].text,/引用的原图/);
  assert.equal(jobs.length,2);
  push('krea','/draw #krea2 1024x1024 tea',quoted('another',true));
  await panel.live.flush();
  assert.equal(jobs[2].referenceImage,undefined);
  assert.deepEqual(calls,[]);
  assert.equal(downloads.length,1);

  // Drawing commands run ahead of the 3 s chat aggregation window.
  push('photo','',{attachments:[{url,content_type:'image/png'}],message_scene:{ext:['msg_idx=photo-index']}});
  push('before-gate',command,{message_scene:{ext:['ref_msg_idx=photo-index']}});
  await panel.live.flush();
  assert.deepEqual(jobs[3].referenceImage,png);
  assert.equal(downloads.length,2);
  const roles=[...calls];
  push('after-gate',command,quoted('photo-index',true));
  await panel.live.flush();
  assert.deepEqual(jobs[4].referenceImage,png);
  assert.equal(downloads.length,2);
  assert.deepEqual(calls,roles);
  push('stale',command,quoted('expired'));
  await panel.live.flush();
  assert.equal(jobs.length,5);
  assert.match(sent.at(-1).segments[0].text,/引用的原图/);
  assert.doesNotMatch(JSON.stringify(panel.snapshot()),/private-test-parameter|rkey=|base64,/);
});

test('switching vision models preserves a compatible result and routes new content to the current model',async t=>{
  let version='v1';
  const calls=[];
  const models={
    ready:true, get visionCacheVersion(){return version;},
    async describeImage(){
      const current=version;
      calls.push(current);
      return {summary:current,samples:1};
    },
  };
  let bytes=png;
  const cache=new ImageCache(workspace(t),config.imageCache,models,async()=>bytes);
  t.after(()=>cache.close());
  const run=async()=>{
    const message={groupId:'room',attachments:[{id:'x'}]};
    await cache.enrich(message,[source],AbortSignal.timeout(2000),undefined,()=>{});
    return message.attachments[0].description;
  };
  assert.equal(await run(),'v1');
  version='v2';
  assert.equal(await run(),'v1');
  bytes=Buffer.concat([png,Buffer.of(1)]);
  assert.equal(await run(),'v2');
  assert.deepEqual(calls,['v1','v2']);
  assert.equal(cache.snapshot().files,2);
});

test('a failed caption falls back per message, refreshes history and preserves the other turns of a batch',async t=>{
  let attempts=0;
  const requests=[],sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    requests.push({role:req.role,data:JSON.parse(req.content)});
    return {text:req.role==='interest'?'{"g":[true,"感兴趣",10]}':'{"text":"看到了后面的消息"}'};
  }}});
  const host=new Harness(config,{models,output:{async send(reply){sent.push(reply);}}});
  t.after(()=>host.stop());
  const groupId='qq:123:group:room';
  const photo=id=>({groupId,userId:'alice',id,text:'',attachments:[{id:'img',kind:'image/jpeg'}]});
  const cache=new ImageCache(workspace(t),config.imageCache,{
    roleReady:()=>!attempts,async describeImage(){attempts++;throw Error('do not expose me');},
  },async()=>png);
  t.after(()=>cache.close());
  host.receive(photo('one'),(m,abort)=>cache.enrich(m,[{id:'img',url}],abort,undefined,()=>{}));
  host.receive(photo('two'),async m=>{m.attachments[0].description='后面的花';});
  host.receive({id:'last',groupId,userId:'bob',text:'这些是什么？'});
  await host.flush();
  assert.equal(attempts,1);
  assert.deepEqual(requests.map(r=>r.role),['interest','main']);
  for(const {data} of requests){
    assert.equal(data.messages.find(m=>m.id==='one').attachments[0].description,'图片识别失败');
    assert.equal(data.messages.find(m=>m.id==='two').attachments[0].description,'后面的花');
    assert.equal(data.messages.at(-1).text,'这些是什么？');
    assert.doesNotMatch(JSON.stringify(data),/do not expose/);
  }
  assert.equal(sent.length,1);
});

test('cancelled or permission-denied preparation cannot resume a turn via the caption fallback',async t=>{
  const {BridgeError}=await import('../../bin/shared/errors.js');
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(){assert.fail('unexpected inference');}}});
  const tasks=[];
  const host=new Harness(config,{models,onTask:e=>tasks.push(e),output:{async send(){assert.fail('unexpected send');}}});
  t.after(()=>host.stop());
  const groupId='qq:123:group:room';
  const photo=id=>({groupId,userId:'alice',id,text:'',mentionedBot:true,attachments:[{id:'img',kind:'image'}]});
  host.receive(photo('denied'),async()=>{throw new BridgeError('QQ_DENIED','denied');});
  await host.flush();
  assert.ok(tasks.some(e=>e.error==='QQ_DENIED'));
  const start=Promise.withResolvers();
  host.receive(photo('cancel'),async(_,signal)=>{
    start.resolve();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  const done=host.flush();
  await start.promise;
  host.cancelGroups(id=>id===groupId);
  await done;
  assert.ok(tasks.some(e=>e.state==='cancelled'));
  assert.equal(host.messages.get(groupId,'cancel').attachments[0].description,undefined);
});

test('image summary writes resume after storage recovers without new reads or reviving deleted rows',async t=>{
  const root=join(workspace(t),'cache');
  let warnings=0;
  const data=new ImageSummaries(root,[],60000,()=>warnings++,()=>{});
  t.after(()=>data.close());
  const [keep,remove]=['a'.repeat(64),'b'.repeat(64)];
  await data.put(keep,{summary:'one'});
  await data.put(remove,{summary:'two'});
  assert.equal(warnings,1);
  data.delete(remove);
  mkdirSync(root);
  const path=join(root,keep+'.json');
  for(let i=0;i<100 && !existsSync(path);i++)await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(JSON.parse(readFileSync(path,'utf8')).summary,'one');
  assert.deepEqual(readdirSync(root),[keep+'.json']);
});
