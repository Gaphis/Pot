import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../../bin/harness/contracts.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { Controller } from '../../bin/admin/controller.js';
import { QQGateway, translate } from '../../bin/plugin/qq/gateway.js';
import { BridgeError } from '../../bin/shared/errors.js';
import { connectionDelay } from '../../bin/harness/models/failures.js';
import { PiProvider } from '../../bin/harness/pi-provider.js';
import { gate, answer } from './role-fixtures.mjs';

const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
const config=(overrides={})=>configSchema.parse({...defaults,persona:'测试',directWindowMs:0,...overrides});
const trigger={groupId:'qq:123:group:test',userId:'member',id:'m',text:'问题',attachments:[],mentionedBot:true};
const turn={kind:'direct',triggers:[trigger]};
const disconnected=()=>new BridgeError('NETWORK_ERROR','private diagnostic',undefined,{kind:'network',retryable:true});
const overload=(ms=50)=>new BridgeError('PROVIDER_ERROR','private diagnostic',undefined,
  {kind:'overload',status:503,retryAfterMs:ms,retryable:true});

test('new connections and model requests default to 60 seconds with independent limits',async()=>{
  const cfg=config();
  assert.equal(cfg.connectionTimeoutMs,60000);
  assert.equal(cfg.timeoutMs,60000);
  assert.throws(()=>config({connectionTimeoutMs:0}));
  const seen=[];
  const router=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    seen.push([req.connectionTimeoutMs,req.timeoutMs]);
    return answer('ok');
  }}});
  await router.ask('main',turn,AbortSignal.timeout(2000));
  cfg.connectionTimeoutMs=2000;
  cfg.timeoutMs=7000;
  await router.ask('main',turn,AbortSignal.timeout(2000));
  assert.deepEqual(seen,[[60000,60000],[2000,7000]]);
});

test('explicit network rejection retries the same prompt and preserves the independent format correction budget',async()=>{
  const sent=[],events=[];
  const model=new ModelRouter(config({outputRetries:1,connectionRetries:2}),'deepseek',{deepseek:{
    async complete(request){
      sent.push(request.content);
      if (sent.length===1) throw disconnected();
      if (sent.length===2) return {text:'invalid JSON'};
      if (sent.length===3) throw overload(900);
      return answer('收到');
    },
  }},event=>events.push(event));
  const result=await model.ask('main',turn,AbortSignal.timeout(6000));
  assert.equal(result.answer.text,'收到');
  assert.equal(sent[0],sent[1]);
  assert.ok(JSON.parse(sent[2]).outputRetry);
  assert.equal(sent[2],sent[3]);
  assert.deepEqual(events.map(e=>e.failureCode),['NETWORK_ERROR','INVALID_MAIN_JSON','PROVIDER_ERROR',undefined]);
  assert.deepEqual(events.map(e=>e.retryCause),[undefined,'NETWORK_ERROR','INVALID_MAIN_JSON','PROVIDER_ERROR']);
  assert.ok(events[0].retryDelayMs>=400);
  assert.equal(events[1].retryDelayMs,0);
  assert.ok(events[2].retryDelayMs>=900);
  assert.equal(events[3].retryDelayMs,undefined);
  assert.doesNotMatch(JSON.stringify(events),/private diagnostic/);
});

test('backoff is cancellable and never replays across model reassignment',async()=>{
  for (const cancel of [true,false]){
    const stop=new AbortController(), started=Promise.withResolvers();
    let calls=0;
    const provider={async complete(){calls++;throw disconnected();}};
    const router=new ModelRouter(config(),'deepseek',{deepseek:provider},undefined,undefined);
    router.onUsage(e=>started.resolve(e));
    const task=router.ask('main',turn,stop.signal);
    const report=await started.promise;
    assert.ok(report.retryDelayMs>0);
    if (cancel) stop.abort();
    else router.refreshPi({provider:'deepseek',model:'other',ready:true,reasoning:'none',images:false,search:false},{deepseek:provider});
    await assert.rejects(task,cancel?{name:'AbortError'}:{code:'NETWORK_ERROR'});
    assert.equal(calls,1);
  }
});

test('retry policy distinguishes admission failures from paid calls and unknown delivery outcomes',()=>{
  const request={role:'main',signal:new AbortController().signal};
  for(const err of [
    new BridgeError('TIMEOUT','unknown'),new BridgeError('BRIDGE_EXIT','unknown'),
    new BridgeError('PROVIDER_ERROR','unknown'),overload(8000),
    new BridgeError('NETWORK_ERROR','partial',undefined,{kind:'interrupted',retryable:false}),
    new BridgeError('RATE_LIMITED','paid',{input:1,output:0},{kind:'rate_limit',retryable:true}),
  ])assert.equal(connectionDelay(err,request,0,2),undefined);
  assert.ok(connectionDelay(new BridgeError('BUSY','not admitted'),request,0,2)>=150);
  for(const extra of [{webSearch:true},{role:'outbound'}])
    assert.equal(connectionDelay(overload(),{...request,...extra},0,2),undefined);
  assert.equal(connectionDelay(disconnected(),request,0,0),undefined);
  assert.equal(connectionDelay(disconnected(),request,2,2),undefined);
  assert.throws(()=>config({connectionRetries:4}));
});

test('same-model limits are shared, expire without a paid probe and cannot revive a retired binding',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const changes=[];
  let calls=0;
  const provider={async complete(){
    if(++calls===1) throw new BridgeError('RATE_LIMITED','private',undefined,
      {kind:'rate_limit',status:429,retryable:true,retryAfterMs:90000});
    return answer('ok');
  }};
  const router=new ModelRouter(config(),'deepseek',{deepseek:provider});
  router.onAvailability(e=>changes.push(e.retryInMs));
  const ask=()=>router.ask('main',turn,new AbortController().signal);
  await assert.rejects(ask(),{code:'RATE_LIMITED'});
  assert.equal(router.ready,true);
  assert.equal(router.roleReady('main'),false);
  assert.equal(router.roleReady('interest'),false);
  await assert.rejects(ask(),{code:'RATE_LIMITED'});
  t.mock.timers.tick(89999);
  assert.equal(router.roleReady('main'),false);
  t.mock.timers.tick(1);
  assert.equal(router.ready,true);
  assert.equal(calls,1);
  assert.equal((await ask()).answer.text,'ok');
  router.noteFailure('deepseek','INSUFFICIENT_BALANCE');
  assert.equal(router.ready,false);
  router.refreshPi({provider:'deepseek',model:'new',ready:true,reasoning:'none',images:true,search:false},{deepseek:provider});
  t.mock.timers.tick(300000);
  assert.deepEqual(changes,[90000,0,300000]);
  assert.equal(router.ready,true);
});

test('model limits isolate siblings while account failures still pause the provider',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const cfg=config();
  cfg.profiles.deepseek.main.model='heavy';
  cfg.profiles.deepseek.interest.model='light';
  const calls=[],changes=[];
  const provider={async complete(request,target){
    calls.push([request.role,target.model]);
    if(request.role==='main')throw new BridgeError('RATE_LIMITED','private',undefined,
      {kind:'rate_limit',status:429,retryAfterMs:20000,retryable:true});
    return gate(false,'普通闲聊');
  }};
  const router=new ModelRouter(cfg,'deepseek',{deepseek:provider});
  router.onAvailability(change=>changes.push(change));
  await assert.rejects(router.ask('main',turn,AbortSignal.timeout(1000)),{code:'RATE_LIMITED'});
  assert.equal(router.ready,true);
  assert.equal(router.roleReady('main'),false);
  assert.equal(router.roleReady('interest'),true);
  assert.deepEqual(router.pauses.map(({provider,model,code})=>({provider,model,code})),
    [{provider:'deepseek',model:'heavy',code:'RATE_LIMITED'}]);
  await router.ask('interest',turn,AbortSignal.timeout(1000));
  await assert.rejects(router.ask('main',turn,AbortSignal.timeout(1000)),{code:'RATE_LIMITED'});
  assert.deepEqual(calls,[['main','heavy'],['interest','light']]);
  t.mock.timers.tick(20000);
  assert.equal(router.ready,true);
  assert.deepEqual(changes.map(({model,retryInMs})=>[model,retryInMs]),[['heavy',20000],['heavy',0]]);
  router.noteFailure('deepseek','AUTH_FAILED');
  assert.equal(router.ready,false);
  assert.equal(router.roleReady('main'),false);
  assert.equal(router.roleReady('interest'),false);
  assert.equal(router.pauses.at(-1).model,undefined);
});

async function managed(t,complete){
  const root=mkdtempSync(join(tmpdir(),'pot-model-notice-'));
  const sent=[];
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('fixture');});
  t.mock.method(QQGateway.prototype,'send',async function(r){
    assert.equal(this.hooks.allowReply(r.groupId),true);
    sent.push(r);
    return {id:'sent-'+sent.length};
  });
  t.mock.method(QQGateway.prototype,'groupScope',async()=>'all');
  t.mock.method(QQGateway.prototype,'groupName',async()=>'fixture');
  const cfg=config();
  const router=new ModelRouter(cfg,'deepseek',{deepseek:{complete}});
  const panel=new Controller({config:cfg,models:router,allowSend:true,file:join(root,'admin.local.json'),
    initialUrl:'ws://127.0.0.1:6700',perPeer:true});
  t.after(async()=>{await panel.shutdown();rmSync(root,{recursive:true,force:true});});
  await panel.action('qq-connect',{appId:'123',appSecret:'fixture'});
  let serial=0;
  const emit=(id='G',kind='group',mention=true)=>{
    const n=String(++serial);
    const frame=translate('123',kind==='friend'?'C2C_MESSAGE_CREATE':mention?'GROUP_AT_MESSAGE_CREATE':'GROUP_MESSAGE_CREATE',
      {id:n,content:'请回答'+n,timestamp:new Date().toISOString(),group_openid:id,author:{member_openid:'m',user_openid:id}});
    hooks.receive(frame.peer,frame.message,frame.images,frame.sender);
    return frame.message;
  };
  const mode=async(id,kind,reply)=>panel.action('qq-mode',{id,kind,appId:'123',read:true,reply});
  for(const [id,kind,reply] of [['G','group',true],['R','group',false],['F','friend',true]]){
    emit(id,kind);
    await mode(id,kind,reply);
  }
  return {panel,router,sent,emit,mode};
}

test('a live provider pause sends a scoped notice once, keeps grants and resumes on the next request',async t=>{
  let calls=0,offline=true;
  const {panel,router,sent,emit,mode}=await managed(t,async req=>{
    calls++;
    if(offline) throw new BridgeError('AUTH_FAILED','sensitive provider response');
    return req.role==='interest'?gate(true,'直接请求'):answer('正常回复');
  });
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const flush=()=>panel.live.flush();
  emit('F','friend');await flush();
  assert.equal(router.ready,false);
  assert.equal(sent.length,1);
  assert.equal(panel.snapshot().modelPauses[0].code,'AUTH_FAILED');
  assert.equal(panel.snapshot().dialogues.find(d=>d.id==='G').noticeOnly,true);
  assert.equal(panel.snapshot().dialogues.find(d=>d.id==='R').noticeOnly,undefined);
  assert.match(sent[0].segments[0].text,/模型暂时不可用/);
  const previous=calls;
  emit('F','friend');emit('G','group',false);emit('R');await flush();
  assert.equal(sent.length,1);
  emit();await flush();
  assert.equal(sent.length,2);
  emit();await flush();
  assert.equal(sent.length,2);
  assert.equal(calls,previous);
  assert.doesNotMatch(JSON.stringify(sent),/sensitive|AUTH_FAILED|账号|余额/);
  assert.equal(panel.snapshot().entries.log.some(r=>r.text.includes('sensitive')),false);
  await mode('G','group',false);
  offline=false;
  t.mock.timers.tick(60001);
  assert.equal(router.ready,true);
  assert.deepEqual(panel.snapshot().modelPauses,[]);
  emit();await flush();
  assert.equal(sent.length,2,'revoked group must stay quiet after recovery');
  emit('F','friend');await flush();
  assert.equal(sent.length,3);
  assert.equal(sent.at(-1).segments[0].text,'正常回复');
});

test('an outage notice waiting in a room queue is cancelled on withdrawal',async t=>{
  const {panel,router,sent,emit}=await managed(t,async()=>assert.fail('no inference while paused'));
  router.noteFailure('deepseek','AUTH_FAILED');
  const m=emit();
  panel.chat.withdraw(m.groupId,m.id,m.userId);
  await panel.live.flush();
  assert.deepEqual(sent,[]);
});

test('Pi JSONL carries an HTTP rejection to the host and only the failed stage is retried',async t=>{
  const saved={NODE_OPTIONS:process.env.NODE_OPTIONS,POT_PI_BRIDGE:process.env.POT_PI_BRIDGE};
  let pi;
  try {
    delete process.env.POT_PI_BRIDGE;
    process.env.NODE_OPTIONS='--import='+new URL('./offline-http.mjs',import.meta.url).href;
    pi=new PiProvider({deepseek:true,openai:false});
  } finally {
    for(const [name,value] of Object.entries(saved)){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
  }
  t.after(()=>pi.close());
  const events=[];
  const router=new ModelRouter(config({connectionRetries:1}),'deepseek',{deepseek:pi},event=>events.push(event));
  const response=await router.ask('main',{...turn,triggers:[{...trigger,text:'pot-retry-first-503'}]},AbortSignal.timeout(8000));
  assert.equal(response.answer.text,'PI pot-retry-first-503');
  assert.deepEqual(events.map(e=>e.failed),[true,false]);
  assert.equal(events[0].transport.status,503);
  assert.equal(events[0].retryCause,undefined);
  assert.equal(events[1].retryCause,'PROVIDER_ERROR');
});

test('Pi retries explicit transient API failures before output, preserving paid and partial failures',async t=>{
  const {offlineCodex}=await import('./codex-fixture.mjs');
  const {provider,selection,requests}=await offlineCodex(t);
  const events=[];
  const router=new ModelRouter(config(),'deepseek',{'openai-codex':provider},e=>events.push(e),selection);
  const ask=kind=>router.ask('main',{...turn,triggers:[{...trigger,text:'pot-api-error-'+kind}]},AbortSignal.timeout(8000));
  assert.equal((await ask('retry')).answer.text,'ok');
  assert.equal(events[0].transport.kind,'api_error');
  assert.equal(events[0].transport.retryable,true);
  assert.equal(events[1].attempt,2);
  assert.deepEqual(requests()[0],requests()[1]);
  for (const kind of ['paid','partial','unknown']) {
    await assert.rejects(ask(kind),{code:'PROVIDER_ERROR'});
    assert.equal(events.at(-1).transport.retryable,false);
    assert.equal(events.at(-1).retryDelayMs,undefined);
  }
  assert.equal(requests().length,5);
  assert.deepEqual(events[2].usage,{input:8,cacheRead:4,cacheWrite:0,output:0,totalTokens:12,cacheReported:true});
  assert.doesNotMatch(JSON.stringify(events),/private fixture error/);
});

test('the real Codex SSE client respects Retry-After and does not change the prompt or session',async t=>{
  const {offlineCodex}=await import('./codex-fixture.mjs');
  const {provider,selection,requests}=await offlineCodex(t);
  const events=[];
  const router=new ModelRouter(config(),'deepseek',{'openai-codex':provider},e=>events.push(e),selection);
  const reply=await router.ask('main',{...turn,triggers:[{...trigger,text:'pot-codex-first-429'}]},AbortSignal.timeout(8000));
  assert.equal(reply.answer.text,'ok');
  assert.deepEqual(events.map(e=>e.failureCode),['RATE_LIMITED',undefined]);
  assert.equal(events[0].transport.retryAfterMs,1000);
  assert.ok(events[0].retryDelayMs>=1000);
  assert.equal(requests().length,2);
  assert.deepEqual(requests()[0],requests()[1]);
  assert.doesNotMatch(JSON.stringify(events),/do not expose/);
});

test('repeated temporary rejection stops after the configured limit and reopens without replay',async()=>{
  const calls=[],events=[];
  const provider={async complete(req){calls.push(req.content);throw overload();}};
  const router=new ModelRouter(config({connectionRetries:1}),'deepseek',{deepseek:provider},e=>events.push(e));
  const ask=()=>router.ask('main',turn,AbortSignal.timeout(5000));
  await assert.rejects(ask(),{code:'PROVIDER_ERROR'});
  assert.equal(router.ready,true);
  assert.equal(router.roleReady('main'),false);
  assert.equal(router.roleReady('interest'),false);
  await assert.rejects(ask(),{code:'PROVIDER_ERROR'});
  assert.equal(calls.length,2);
  assert.equal(events[0].transport.kind,'overload');
  assert.equal(events[1].retryDelayMs,undefined);
  assert.equal(events[1].failureCode,'PROVIDER_ERROR');
});


test('an accepted background task finishes with one short notice if the model becomes unavailable',async()=>{
  const {Delegations}=await import('../../bin/harness/delegations.js');
  const work=new Delegations();
  const sent=[];
  await work.submit({name:'搜索',message:trigger,sourceIds:[trigger.id],allowed:()=>true,acknowledgement:'我看看',
    send:async(segments,signal,sequence)=>sent.push({sequence,text:segments[0].text}),
    run:async()=>{throw new BridgeError('BRIDGE_EXIT','raw secret');},
  },new AbortController().signal);
  await work.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.match(sent[1].text,/模型暂时不可用/);
  assert.doesNotMatch(sent[1].text,/raw|BRIDGE_EXIT/);
});

test('only an addressed gate failure gets a rate-limited notice after all four attempts',async t=>{
  const calls=[];
  const {panel,sent,emit}=await managed(t,async req=>{
    calls.push(req.role);
    return {text:'{"reply":"invalid"}'};
  });
  emit('G','group',false);
  await panel.live.flush();
  assert.equal(sent.length,0);
  assert.deepEqual(calls,Array(4).fill('interest'));
  emit();
  await panel.live.flush();
  assert.equal(calls.length,8);
  assert.equal(sent.length,1);
  assert.match(sent[0].segments[0].text,/没处理好/);
  emit();
  await panel.live.flush();
  assert.equal(sent.length,1);
});

test('429 delays only pending memory on the affected provider and frees the room for interactive work',async t=>{
  const {Harness}=await import('../../bin/harness/harness.js');
  const {setImmediate:tick}=await import('node:timers/promises');
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1700000000000});
  const cfg=config();
  cfg.profiles.deepseek.main.model='heavy';
  const provider={async complete(){
    throw new BridgeError('RATE_LIMITED','limited',undefined,{kind:'rate_limit',retryable:true,status:429,retryAfterMs:21000});
  }};
  const model=new ModelRouter(cfg,'deepseek',{deepseek:provider});
  const host=new Harness(cfg,{models:model,output:{async send(){assert.fail();}}});
  t.after(()=>host.stop());
  const ran=[],active=Promise.withResolvers();
  const run=name=>async()=>{ran.push(name);return 'observed';};
  host.background.enqueue('memory','other',[],async signal=>{
    await active.promise;
    signal.throwIfAborted();
    return run('in flight')();
  });
  await tick();
  await assert.rejects(model.ask('main',turn,new AbortController().signal),{code:'RATE_LIMITED'});
  assert.equal(model.memoryRetryAt,Date.now()+21000);
  host.background.enqueue('memory','same',[],run('resume'));
  const stopped=host.background.schedule('memory','cancelled',[],run('cancelled'));
  active.resolve();
  await tick();
  assert.deepEqual(ran,['in flight']);
  assert.equal(host.background.occupancy().running,0);
  host.background.cancel(stopped.id);
  assert.equal((await stopped.done).state,'cancelled');
  await host.background.schedule('direct','same',[],run('interactive')).done;
  await host.background.schedule('batch','same',[],run('batch')).done;
  t.mock.timers.tick(20999);
  await tick();
  assert.deepEqual(ran,['in flight','interactive','batch']);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(ran,['in flight','interactive','batch','resume']);
  assert.equal(host.background.busy,false);
  const other=new ModelRouter(cfg,'deepseek',{deepseek:provider});
  other.noteFailure('different','RATE_LIMITED');
  other.noteFailure('deepseek','AUTH_FAILED');
  assert.equal(other.memoryRetryAt,0);
});

test('a retryable 429 yields memory during the retry delay before any terminal pause',async()=>{
  const controller=new AbortController();
  const model=new ModelRouter(config(),'deepseek',{deepseek:{async complete(){
    throw new BridgeError('RATE_LIMITED','retry',undefined,{kind:'rate_limit',status:429,retryAfterMs:1800,retryable:true});
  }}},()=>controller.abort());
  const before=Date.now();
  await assert.rejects(model.ask('main',turn,controller.signal),{name:'AbortError'});
  assert.deepEqual(model.pauses,[]);
  assert.ok(model.memoryRetryAt>=before+1800 && model.memoryRetryAt<=Date.now()+1800);
});
