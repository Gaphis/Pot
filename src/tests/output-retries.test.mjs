import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BridgeError} from '../../bin/bridge/protocol.js';
import {loadConfig} from '../../bin/harness/config.js';
import {configSchema,messageSchema} from '../../bin/harness/contracts.js';
import {GateHistory} from '../../bin/harness/gate-history.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {UsageMeter} from '../../bin/harness/usage.js';

const cfg=loadConfig(new URL('../../config/harness.json',import.meta.url));
const usage={input:10,cacheRead:90,output:4,totalTokens:104};
const trigger=(id='m1')=>messageSchema.parse({id,groupId:'room',userId:'uid',mentionedBot:true,text:'测试提问'});
const answer={text:'{"text":"有效回答"}',usage};
const gate={text:'{"reply":true,"needRag":false}',usage};
const query={question:'问题',intent:'detail',position:'all'};
function router(complete,outputRetries=1) {
  const events=[],meter=new UsageMeter();
  const models=new ModelRouter({...cfg,outputRetries},'deepseek',{deepseek:{complete}},event=>{
    events.push(event);
    meter.record(event);
  });
  return {events,models,meter};
}

test('the failed stage alone retries, tools run once and no rejected text reaches history or QQ',async()=>{
  const attempts=[],sent=[];
  let gates=0,mains=0,searches=0,prepared=0,details=0;
  const {models,meter,events}=router(async req=>{
    const data=JSON.parse(req.content);
    attempts.push([req.role,data]);
    if(req.role==='interest'){
      if(++gates===1)return {text:'not JSON - should not be repeated',usage};
      if(gates===2)return {text:JSON.stringify({reply:true,needRag:false,webQuery:'public example',
        imageQuery:{source:1,images:'all',intent:'detail'}}),usage};
      return gate;
    }
    if(++mains===1)return {text:'{"text":"rejected secret","bad":1}',usage};
    return answer;
  });
  const bot=new Harness(cfg,{models,output:{async send(reply){sent.push(reply);}},
    inspect:async()=>{details++;return {status:'observed',basis:'detail evidence'};},
    web:async()=>{searches++;return {status:'found',sources:[{title:'site',site:'example.org',summary:'web evidence'}]};}});
  bot.receive({...trigger(),attachments:[{id:'a',kind:'image'}]},async()=>{prepared++;});
  await bot.flush();
  assert.deepEqual(attempts.map(a=>a[0]),['interest','interest','main','main']);
  for (const i of [0,2]){
    const {outputRetry,...second}=attempts[i+1][1];
    assert.ok(outputRetry);
    assert.deepEqual(second,attempts[i][1]);
  }
  assert.equal(searches,1);assert.equal(prepared,1);assert.equal(details,1);
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.match(sent[0].segments[0].text,/原图.*网页/);
  assert.equal(sent[1].segments[0].text,'有效回答');
  assert.deepEqual(events.map(e=>[e.attempt,e.failed]),[[1,true],[2,false],[1,true],[2,false]]);
  const {session}=meter.snapshot();
  assert.equal(session.calls,4);
  assert.equal(session.failed,2);
  assert.equal(session.retries,2);
  assert.equal(session.totalTokens,416);
  assert.equal(session.chat.hitRate,0.9);
  bot.receive(trigger('m2'));await bot.flush();
  assert.deepEqual(attempts.at(-1)[1].messages.map(m=>m.text),['测试提问',sent[0].segments[0].text,'有效回答','测试提问']);
  assert.doesNotMatch(JSON.stringify([attempts,events,sent]),/rejected secret|should not be repeated/);
});

test('invalid gate focus retries before any dispatch, a skip after retry is terminal',async()=>{
  let n=0;
  const sent=[];
  const {models,events}=router(async()=>{
    if(++n===1)return {text:'{"reply":true,"needRag":false,"focus":[9]}'};
    return {text:'{"reply":false,"needRag":false}'};
  });
  const bot=new Harness(cfg,{models,output:{async send(reply){sent.push(reply);}}});
  bot.receive(trigger());await bot.flush();
  assert.deepEqual(events.map(e=>e.role),['interest','interest']);
  assert.equal(sent.length,0);
  assert.equal(bot.mainHistories.size,0);
});

test('bad image data retries with original files, no fabricated cache misses, invalid numbering is rejected',async()=>{
  const calls=[];
  const {models,meter}=router(async req=>{
    calls.push(req);
    const n=calls.length;
    if(n===1)throw new BridgeError('INCOMPLETE','truncated',usage);
    if(n===2)return {text:'图像说明',usage};
    if(n===3)return {text:'{"status":"candidate","basis":"  "}',usage};
    if(n===4)return {text:'{"status":"observed","basis":"图示"}',usage};
    const item={index:1,status:'unknown',basis:'unknown'};
    return {text:JSON.stringify({items:[item,{...item,index:n===5?1:2}]}),usage};
  });
  const signal=new AbortController().signal;
  const a='a'.repeat(64),b='b'.repeat(64);
  assert.equal((await models.describeImage(a,signal)).summary,'图像说明');
  assert.equal((await models.inspectImage(a,query,signal)).basis,'图示');
  assert.equal((await models.inspectAlbum([a,b],query,signal)).length,2);
  assert.deepEqual(calls.map(r=>r.imageSha256),[a,a,a,a,[a,b],[a,b]]);
  const {session}=meter.snapshot();
  assert.equal(session.vision.retries,1);assert.equal(session.detail.retries,2);
  assert.equal(session.failed,3);
  assert.equal(session.chat.hitRate,null);
  assert.equal(session.vision.cacheRead,180);assert.equal(session.detail.cacheRead,360);
  assert.equal(session.totalTokens,624);
});

test('malformed replies honor the configured retry limit and cancellation',async()=>{
  for(const retries of [0,1,2,3]){
    const {models,events}=router(async()=>({text:'bad output'}),retries);
    await assert.rejects(models.ask('main',{kind:'direct',triggers:[trigger()]},new AbortController().signal),{code:'INVALID_MAIN_JSON'});
    assert.equal(events.length,retries+1);
  }
  assert.equal(configSchema.safeParse({...cfg,outputRetries:4}).success,false);
  const controller=new AbortController();
  const {models,events}=router(async()=>({text:'invalid'}));
  models.onUsage(()=>controller.abort());
  await assert.rejects(models.ask('main',{kind:'direct',triggers:[trigger()]},controller.signal),{name:'AbortError'});
  assert.equal(events.length,1);
});

test('transport failures, account errors, rate limits, timeouts and unknown delivery outcomes do not retry',async()=>{
  for(const code of ['AUTH_FAILED','INSUFFICIENT_BALANCE','RATE_LIMITED','TIMEOUT','PROVIDER_ERROR','BRIDGE_EXIT']){
    const {models,events}=router(async()=>{throw new BridgeError(code,'failure',usage);});
    await assert.rejects(models.ask('main',{kind:'direct',triggers:[trigger()]},new AbortController().signal),{code});
    assert.equal(events.length,1);
  }
  let sends=0;
  const {models,events}=router(async req=>req.role==='main'?answer:gate);
  const bot=new Harness(cfg,{models,output:{async send(){sends++;throw new BridgeError('QQ_SEND','unknown');}}});
  bot.receive(trigger());await bot.flush();
  assert.equal(sends,1);assert.equal(events.length,2);
});

test('an empty compaction retries only the summary and folds history once',async()=>{
  let n=0;
  const {models,events}=router(async req=>{
    if(req.role==='compact')return {text:++n===1?'  ':'短摘要',usage};
    assert.equal(JSON.parse(req.content).historySummary.text,'短摘要');
    return gate;
  });
  const history=new GateHistory();
  const a=trigger('a'),b=trigger('b');
  history.append(a);
  history.prepare('gate','direct',[a],256000,256).record({input:240000,output:10});
  history.append(b);
  await models.ask('interest',{kind:'direct',triggers:[b],gateHistory:history},new AbortController().signal);
  assert.deepEqual(events.map(e=>e.role),['compact','compact','interest']);
  assert.equal(history.stats().compactions,1);
});
