import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AdminEvents} from '../../bin/admin/events.js';
import {InterestSettings} from '../../bin/admin/interest-settings.js';
import {readDecision,decisionSchema} from '../../bin/harness/models/output.js';
import {BridgeError} from '../../bin/bridge/protocol.js';
import {loadConfig} from '../../bin/harness/config.js';
import {configSchema,messageSchema} from '../../bin/harness/contracts.js';
import {GateHistory} from '../../bin/harness/gate-history.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {UsageMeter} from '../../bin/harness/usage.js';

const {personaFile,...defaults}=JSON.parse(readFileSync(new URL('../../config/harness.defaults.json',import.meta.url)));
const cfg=configSchema.parse({...defaults,persona:'测试',directWindowMs:0});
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
    if(mains===2)return {text:'',usage,toolCall:{name:'inspect_image',arguments:{source:1,images:'all'}}};
    if(mains===3)return {text:'',usage,toolCall:{name:'verify_public',arguments:{keywords:'Python SyntaxError'}}};
    return answer;
  });
  const bot=new Harness(cfg,{models,output:{async send(reply){sent.push(reply);}},
    inspect:async()=>{details++;return {status:'observed',basis:'Python SyntaxError'};},
    research:async(_group,request)=>{assert.deepEqual(request,{prompt:'Python SyntaxError'});searches++;return {status:'found',sources:[{title:'site',site:'example.org',summary:'web evidence'}]};}});
  bot.receive({...trigger(),text:'请联网核实截图',attachments:[{id:'a',kind:'image'}]},async()=>{prepared++;});
  await bot.flush();
  assert.deepEqual(attempts.map(a=>a[0]),['interest','interest','main','main','main','main']);
  for (const i of [0,2]){
    const {outputRetry,...second}=attempts[i+1][1];
    assert.ok(outputRetry);
    assert.deepEqual(second,attempts[i][1]);
  }
  assert.equal(searches,1);assert.equal(prepared,1);assert.equal(details,1);
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.match(sent[0].segments[0].text,/原图/);
  assert.equal(sent[1].segments[0].text,'有效回答');
  assert.deepEqual(events.map(e=>[e.attempt,e.failed]),[[1,true],[2,false],[1,true],[2,false],[1,false],[1,false]]);
  const {session}=meter.snapshot();
  assert.equal(session.calls,6);
  assert.equal(session.failed,2);
  assert.equal(session.retries,2);
  assert.equal(session.totalTokens,624);
  assert.equal(session.chat.hitRate,0.9);
  bot.receive(trigger('m2'));await bot.flush();
  assert.deepEqual(attempts.at(-1)[1].messages.map(m=>m.text),['请联网核实截图',sent[0].segments[0].text,'有效回答','测试提问']);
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

test('the gate shows a valid nested decision and repairs only an unambiguous flat ambient hint',async()=>{
  const h=new GateHistory('interest'),m=trigger();
  h.append(m);
  const data={reply:true,reason:'延续对话',interestScore:7,ambient:'extended'};
  const limits=[];
  const provider={async complete(req,target){
    limits.push(target.maxTokens);
    const example=req.system.split('\n').find(line=>line.includes('完整格式示例'));
    const sample=JSON.parse(example.match(/\{[^{}]+\}/u)[0]);
    assert.ok(Array.isArray(sample.g));
    assert.deepEqual(decisionSchema.parse(readDecision(JSON.stringify(sample))),
      {reply:false,reason:'普通闲聊',interestScore:3});
    return {text:JSON.stringify(data)};
  }};
  // A deliberately smaller custom limit still exercises the reasoning floor.
  const custom=structuredClone(cfg);
  custom.profiles.deepseek.interest.maxTokens=96;
  for(const reasoning of ['medium','none']){
    const models=new ModelRouter(custom,'deepseek',{'openai-codex':provider},undefined,
      {provider:'openai-codex',model:'fixture',reasoning,ready:true});
    const result=await models.ask('interest',{kind:'direct',triggers:[m],gateHistory:h,detailEnabled:true},
      AbortSignal.timeout(2000));
    assert.deepEqual(result.decision.context,{ambient:'extended'});
    assert.ok(!Object.hasOwn(result.decision,'ambient'));
  }
  assert.deepEqual(limits,[256,96]);
  for(const bad of [{ambient:'wrong'},{context:{ambient:'none'}},{mention:true},{tool:'lookup'}])
    assert.throws(()=>readDecision(JSON.stringify({...data,...bad})),{code:'INVALID_MODEL_OUTPUT'});
});

test('three gate corrections use safe field hints and preserve context before a single reply',async()=>{
  const bad=['not json PRIVATE', '{"reply":true,"PRIVATE":true}', '{"reply":true,"focus":[9]}'];
  const requests=[],sent=[];
  const {models,events,meter}=router(async req=>{
    requests.push(req);
    if (req.role==='main') return answer;
    return bad.length ? {text:bad.shift(),usage} : gate;
  },0);
  const bot=new Harness(cfg,{models,output:{async send(reply){sent.push(reply);}}});
  bot.receive(trigger());await bot.flush();
  assert.deepEqual(requests.map(r=>r.role),['interest','interest','interest','interest','main']);
  assert.deepEqual(events.slice(0,3).map(e=>e.gateIssue),['json','extra','focus']);
  const expected=[/JSON 无法解析/,/未定义的顶层字段/,/focus.*triggerIds/];
  for (const [i,req] of requests.slice(1,4).entries()){
    const {outputRetry,...data}=JSON.parse(req.content);
    assert.match(outputRetry,expected[i]);
    assert.deepEqual(data,JSON.parse(requests[0].content));
    assert.equal(req.cacheSessionId,requests[0].cacheSessionId);
  }
  assert.equal(meter.snapshot().session.interest.retries,3);
  assert.deepEqual(sent.map(r=>r.segments[0].text),['有效回答']);
  assert.doesNotMatch(JSON.stringify([requests,events,sent]),/PRIVATE/);
});

test('gate retry changes apply to the next decision, survive reload and explain exhaustion in live events',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-gate-limit-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'harness.json');
  const {gateOutputRetries,...legacy}=cfg;
  assert.equal(gateOutputRetries,3);
  writeFileSync(file,JSON.stringify(legacy));
  const config=configSchema.parse(legacy);
  const settings=new InterestSettings(config,file);
  const save=limit=>{
    const previous=settings.snapshot().values;
    settings.save({previous,next:{...previous,gateOutputRetries:limit}});
  };
  const panel=new AdminEvents();
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(){
    return {text:'{"reply":"PRIVATE"}'};
  }}},e=>{
    panel.usage(e);
    // Change the setting as the first failure is reported, before a retry.
    if (e.attempt===1) save((config.gateOutputRetries+1)%4);
  });
  const sent=[];
  const bot=new Harness(config,{models,onTask:t=>panel.task(t),output:{async send(r){sent.push(r);}}});
  for(const limit of [3,0,1,2]){
    const next=(limit+1)%4;
    const start=panel.entries.log.length;
    assert.equal(config.gateOutputRetries,limit);
    bot.receive(trigger('m'+limit));
    await bot.flush();
    const attempts=panel.entries.log.slice(start).filter(line=>line.text.includes('INVALID_MODEL_OUTPUT'));
    assert.equal(attempts.length,limit+1);
    assert.equal(attempts.filter(line=>line.text.includes('即将重试')).length,limit);
    const failure=panel.entries.live.at(-1).text;
    assert.match(failure,/门控输出未通过校验.*reply.*布尔值/);
    assert.ok(failure.includes(limit ? '已重试 '+limit+' 次' : '未重试'));
    const disk=loadConfig(file);
    assert.equal(disk.gateOutputRetries,next);
    assert.equal(disk.outputRetries,1);
  }
  assert.equal(sent.length,0);
  assert.doesNotMatch(JSON.stringify(panel.entries),/PRIVATE/);
});

test('cancelling the gate between attempts suppresses the remaining retries',async()=>{
  const stop=new AbortController();
  const {models,events}=router(async()=>({text:'{"reply":false,"defer":"no"}'}));
  models.onUsage(()=>stop.abort());
  await assert.rejects(models.ask('interest',{kind:'direct',triggers:[trigger()]},stop.signal),{name:'AbortError'});
  assert.equal(events.length,1);
  assert.equal(events[0].gateIssue,'defer');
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

test('file and memory tool settings stay out of the gate, null hints do not consume retry budget',async()=>{
  const calls=[];
  const {models,events}=router(async req=>{
    calls.push(req);
    return {text:'{"reply":true,"defer":null,"needRag":null,"focus":null}'};
  });
  const h=new GateHistory('interest');
  for(const active of [false,true,false]){
    const m=messageSchema.parse({...trigger('m'+calls.length),userId:'member'+calls.length,
      attachments:active?[{id:'local',kind:'file'}]:[]});
    h.append(m);
    const result=await models.ask('interest',{kind:'direct',triggers:[m],gateHistory:h,ragEnabled:active,
      researchEnabled:active,drawEnabled:active,scheduleEnabled:active},AbortSignal.timeout(1000));
    assert.equal(result.decision.reply,true);
    assert.equal(result.decision.needRag,undefined);
  }
  assert.deepEqual(events.map(e=>e.attempt),[1,1,1]);
  assert.equal(new Set(calls.map(c=>c.system)).size,1);
  assert.deepEqual(calls.map(c=>JSON.parse(c.content).gateOptions),[undefined,undefined,undefined]);
  for(const text of ['{"reply":null}','{"reply":true,"action":"send"}','{"reply":true,"focus":["unknown"]}'])
    assert.throws(()=>readDecision(text),{code:'INVALID_MODEL_OUTPUT'});
});

test('bad history ranking retries only the constrained ranking step',async()=>{
  const calls=[];
  const {models}=router(async req=>{
    calls.push(JSON.parse(req.content));
    return {text:calls.length===1?'{"indexes":[9]}':'{"indexes":[1]}'};
  });
  const items=[{text:'一'},{text:'二'}];
  const result=await models.rankHistory('二',items,1,AbortSignal.timeout(1000));
  assert.deepEqual(result,[items[1]]);
  assert.match(calls[1].outputRetry,/indexes/);
  assert.deepEqual(calls[0].items,calls[1].items);
});

test('compact gate decisions preserve scoring and hints, reject ambiguous actions and still validate focus',async()=>{
  const fields={focus:[0],context:{ambient:'extended',mention:true,memory:true},defer:false,profileHints:[0]};
  for(const reason of ['直接请求','被点名','延续对话','感兴趣','群聊问句','明确要求安静','普通闲聊']){
    const old=JSON.stringify({reply:true,reason,interestScore:8,...fields});
    const next=JSON.stringify({g:[true,reason,8],...fields});
    assert.deepEqual(readDecision(next),readDecision(old));
  }
  for(const bad of [{g:[1,'感兴趣',7]},{g:[false,'错',2]},{g:[false,'普通闲聊',11]},
    {g:[true,'被点名',4.7]},{g:[true,'直接请求']},{g:[false,'普通闲聊',1],reply:true},
    {g:[true,'被点名',2],reason:'直接请求'},{g:[false,'普通闲聊',0],draw:true}])
    assert.throws(()=>readDecision(JSON.stringify(bad)),{code:'INVALID_MODEL_OUTPUT'});
  const {models,events}=router(async req=>({text:JSON.stringify(JSON.parse(req.content).outputRetry
    ? {g:[false,'普通闲聊',2]}:{g:[true,'被点名',10],focus:[5]})}));
  const response=await models.ask('interest',{kind:'direct',triggers:[trigger()]},AbortSignal.timeout(1000));
  assert.equal(response.decision.reply,false);
  assert.deepEqual(events.map(e=>e.gateIssue),['focus',undefined]);
});

test('an invalid compact decision produces one redacted correction and keeps the original question',async()=>{
  const requests=[];
  const {models,events}=router(async req=>{
    const data=JSON.parse(req.content);
    requests.push(data);
    return {text:requests.length===1 ? '{"g":[true,"PRIVATE",15]}' : '{"g":[true,"直接请求",8]}'};
  });
  const result=await models.ask('interest',{kind:'direct',triggers:[trigger()]},AbortSignal.timeout(1000));
  assert.equal(result.decision.interestScore,8);
  assert.deepEqual(events.map(e=>e.gateIssue),['compact',undefined]);
  const {outputRetry,...second}=requests[1];
  assert.match(outputRetry,/g/);
  assert.doesNotMatch(outputRetry,/PRIVATE/);
  assert.deepEqual(second,requests[0]);
});

test('a negative decision ignores malformed focus, while related keeps four distinct visible IDs',async()=>{
  for(const focus of [['not-in-batch'],[-1],'wrong',{},[{},null]]) {
    assert.equal(readDecision(JSON.stringify({reply:false,focus})).focus,undefined);
    assert.throws(()=>readDecision(JSON.stringify({reply:true,focus})),{code:'INVALID_MODEL_OUTPUT'});
  }
  const {models,events}=router(async()=>({text:JSON.stringify({
    g:[false,'普通闲聊',2],focus:['absent'],related:['fake',7,null,'a','ask','a','absent','gone','b','c','d','e'],
  })}));
  const h=new GateHistory('interest'),last=trigger('ask');
  for(const id of ['a','gone','b','c','d','e'])h.append(trigger(id));
  h.withdraw('room','gone');
  h.append(last);
  const result=await models.ask('interest',{kind:'batch',triggers:[last],gateHistory:h},AbortSignal.timeout(1000));
  assert.equal(result.decision.focus,undefined);
  assert.deepEqual(result.decision.related,['a','b','c','d']);
  assert.deepEqual(events.map(e=>e.attempt),[1]);
});

test('the gate starts at 256 tokens and only truncation expands a retry to 512',async()=>{
  for (const profile of ['openai','deepseek']) {
    assert.equal(cfg.profiles[profile].interest.reasoning,'none');
    assert.equal(cfg.profiles[profile].interest.maxTokens,256);
  }
  const limits=[];
  const {models}=router(async(req,target)=>{
    limits.push(target.maxTokens);
    if(limits.length===1)return {text:'not JSON'};
    if(limits.length<=3)throw new BridgeError('INCOMPLETE','truncated');
    return {text:'{"g":[false,"普通闲聊",1]}'};
  });
  await models.ask('interest',{kind:'batch',triggers:[trigger()]},AbortSignal.timeout(1000));
  assert.deepEqual(limits,[256,256,512,512]);
});
