import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ModelRouter} from '../../bin/harness/models.js';
import {ModelExecutor} from '../../bin/harness/models/executor.js';
import {Harness} from '../../bin/harness/harness.js';
import {RecognitionContext} from '../../bin/harness/recognition.js';
import {loadConfig} from '../../bin/harness/config.js';
import {agentRole,piTargetFor,piSelection} from '../../bin/bridge/protocol.js';

const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
const target=(provider,model,extras={})=>({provider,model,ready:true,reasoning:'low',images:true,search:false,...extras});

test('media, caption, retrieval, profile and image tool calls cannot replace either chat timeline',async()=>{
  const seen=[],events=[];
  const selection=target('openai-codex','test',{imageGeneration:true});
  const provider={
    async complete({role,cacheSessionId:id,content,system}){
      const data=role==='vision'?{}:JSON.parse(content);
      const name=data.stage?'drawingText':role;
      seen.push({name,id,content,system});
      const text={interest:'{"reply":true,"needRag":false}',main:'{"text":"好的"}',memory:'ok',
        rag:'question',vision:'海报',detail:'{"status":"observed","basis":"图上有字"}'}[role];
      return {text,usage:{input:1200,output:20,cacheRead:0}};
    },
    async generate(model,prompt,original,signal,id){
      seen.push({name:'draw',id});
      return {image:Buffer.from('result')};
    },
  };
  const models=new ModelRouter(config,'deepseek',{'openai-codex':provider},e=>events.push(e),selection);
  const bot=new Harness(config,{models,output:{async send(){}},draw:{codex:models.drawingProvider()}});
  const groupId='test-group',signal=AbortSignal.timeout(3000);
  const input={groupId,userId:'member',id:'first',text:'hello',mentionedBot:true};
  bot.receive(input);
  await bot.flush();
  const main=bot.mainHistories.get(groupId),gate=bot.gateHistories.get(groupId);
  const media=new RecognitionContext();
  for(let i=0;i<2;i++){
    const hash=String(i).repeat(64);
    await models.describeImage(hash,signal,undefined,media);
    await models.inspectImage(hash,{question:'海报',intent:'text',position:'all'},signal,groupId);
    await models.ask('rag',{kind:'direct',triggers:[bot.messages.get(groupId,input.id)]},signal);
    await models.refreshProfile('{}',signal,'aaaaaaaaaaaa',{member:'a',beforeAttempt(){},validate(){}});
    await models.drawingProvider().generate({prompt:'海报',groupId},signal);
    await models.drawingText(i?'finished':'accepted','海报',0,signal,i?Buffer.from('image'):undefined,groupId);
  }
  bot.receive({...input,id:'next',text:'follow up'});
  await bot.flush();
  assert.equal(main,bot.mainHistories.get(groupId));
  assert.equal(gate,bot.gateHistories.get(groupId));
  assert.equal(new Set(seen.map(r=>r.id)).size,8);
  for(const name of ['main','interest','vision','detail','memory','rag','draw','drawingText']){
    const calls=seen.filter(r=>r.name===name);
    assert.equal(calls.length,2,name);
    assert.ok(calls[0].id && calls[0].id===calls[1].id,name);
    assert.equal(calls[0].system,calls[1].system);
    if(name==='main'||name==='interest')
      assert.ok(calls[1].content.startsWith(calls[0].content.split('],"kind":')[0]));
    else if(name!=='rag')assert.doesNotMatch(calls[1].content??'',/hello|follow up/);
  }
  assert.equal(events.filter(e=>e.routing==='first').length,8);
  assert.equal(events.filter(e=>e.routing==='reused').length,8);
  await models.refreshProfile('{}',signal,'aaaaaaaaaaaa',{member:'b',beforeAttempt(){},validate(){}});
  await models.refreshProfile('{}',signal,'bbbbbbbbbbbb',{member:'a',beforeAttempt(){},validate(){}});
  assert.equal(new Set(seen.filter(c=>c.name==='memory').map(c=>c.id)).size,3);
  const dm='qq:bot:friend:test';
  bot.receive({...input,id:'dm1',groupId:dm});
  await bot.flush();
  bot.receive({...input,id:'dm2',groupId:dm,text:'next'});
  await bot.flush();
  const gates=seen.filter(r=>r.name==='interest');
  assert.ok(gates[2].id && gates[2].id===gates[3].id && gates[2].id!==gates[0].id);
  assert.deepEqual(JSON.parse(gates[3].content).recent.map(m=>m.text),['hello','好的']);
  assert.ok(gates[3].content.indexOf('"recent"')<gates[3].content.indexOf('"triggers"'));
});

test('agent assignments control the actual request, accounting, cache version and per-role output limits',async()=>{
  const sent=[],usage=[];
  const agents=Object.fromEntries(agentRole.options.map(role=>[role,target('p-'+role,'m-'+role)]));
  const selection=piSelection.parse({...target('base','default'),agents});
  const providers=Object.fromEntries(agentRole.options.map(role=>['p-'+role,{async complete(request,model){
    sent.push([role,request.role,model.provider,model.model,model.maxTokens]);
    return {text:'ok'};
  }}]));
  const executor=new ModelExecutor(config,'deepseek',providers,event=>usage.push(event.target),selection);
  const router=new ModelRouter(executor);
  const signal=AbortSignal.timeout(2000);
  assert.equal(router.ready,true);
  assert.equal((await router.availableModels(signal)).current,'m-main');
  assert.match(router.visionCacheVersion,/m-vision/);
  for(const role of agentRole.options){
    const budget={...config.profiles.deepseek.main,maxTokens:457};
    await executor.run(budget,{role,signal,timeoutMs:1000,content:'test'},value=>value);
    assert.deepEqual(sent.at(-1),[role,role,'p-'+role,'m-'+role,457]);
    assert.equal(usage.at(-1).model,'m-'+role);
    assert.equal(usage.at(-1).reasoning,'low');
  }
});

test('inherited roles follow their own parent and unavailable assignments never silently switch providers',async()=>{
  const selection=piSelection.parse({...target('base','original'),agents:{
    main:target('chat','main'),interest:target('gate','gate'),vision:target('img','vision'),
    memory:target('absent','expired',{ready:false}),detail:target('other','no-vision',{images:false}),
  }});
  assert.equal(piTargetFor(selection,'compact').model,'gate');
  assert.equal(piTargetFor(selection,'mainCompact').model,'main');
  assert.equal(piTargetFor(selection,'rag').model,'original');
  assert.equal(piTargetFor(selection,'detail').model,'no-vision');
  const unused={async complete(){assert.fail('no fallback permitted');}};
  const router=new ModelRouter(config,'deepseek',{base:unused,chat:unused,gate:unused,img:unused,other:unused},
    undefined,selection);
  assert.equal(router.roleReady('detail'),false);
  assert.equal(router.roleReady('memory'),false);
  assert.equal(router.ready,true);
  await assert.rejects(router.refreshProfile('test',AbortSignal.timeout(1000)),{code:'DISABLED'});
  router.noteFailure('img','AUTH_FAILED');
  assert.equal(router.roleReady('vision'),false);
  assert.equal(router.ready,true);
  router.noteFailure('gate','AUTH_FAILED');
  assert.equal(router.ready,false);
});

test('a fresh Pi selection unlocks authenticated providers and captioning without a bridge stays text-only',async()=>{
  const selection=target('openai-codex','fixture');
  const provider={drawingInput:false,async complete(request){
    assert.equal(request.drawing,undefined);
    return {text:'{"text":"caption"}'};
  }};
  const providers={'openai-codex':provider};
  const router=new ModelRouter(config,'deepseek',providers,undefined,selection);
  for(const code of ['AUTH_FAILED','INSUFFICIENT_BALANCE']){
    router.noteFailure('openai-codex',code);
    assert.equal(router.ready,false);
    router.refreshPi(selection,providers);
    assert.equal(router.ready,true);
  }
  const caption=await router.drawingText('finished','sample',0,AbortSignal.timeout(1000),Buffer.from('mock'));
  assert.equal(caption.text,'caption');
});

test('late errors belong to the original Pi handshake even when the same provider object is reused',async()=>{
  const {BridgeError}=await import('../../bin/shared/errors.js');
  for (const path of ['main','draw','search']) {
    const failed=Promise.withResolvers();
    const provider={
      complete:()=>failed.promise,generate:()=>failed.promise,search:()=>failed.promise,
      webFetch:async()=>assert.fail('unexpected fetch'),
    };
    const selection=target('deepseek','same',{imageGeneration:true,search:true});
    const router=new ModelRouter(config,'deepseek',{deepseek:provider},undefined,selection);
    const signal=AbortSignal.timeout(2000);
    const health=[];
    router.onProviderPaused(()=>health.push(router.ready));
    const active=path==='draw' ? router.drawingProvider().generate({prompt:'test'},signal)
      : path==='search' ? router.researchTools('one').search('test',signal)
      : router.ask('main',{kind:'direct',triggers:[{groupId:'one',userId:'u',id:'a',text:'hi',attachments:[]}]},signal);
    const done=assert.rejects(active,{code:'AUTH_FAILED'});
    router.refreshPi(selection,{deepseek:provider});
    failed.reject(new BridgeError('AUTH_FAILED','stale'));
    await done;
    assert.equal(router.ready,true,path);
    assert.deepEqual(health,[]);
    router.noteFailure('deepseek','AUTH_FAILED');
    assert.deepEqual(health,[false]);
    assert.equal(router.ready,false,'a current error must still pause the provider');
  }
});

test('a retired provider cannot retry invalid output on an obsolete connection',async()=>{
  const {BridgeError}=await import('../../bin/shared/errors.js');
  const response=Promise.withResolvers();
  const calls=[];
  const model=target('deepseek','same');
  const old={async complete(){calls.push('old');return response.promise;}};
  const current={async complete(){calls.push('new');return {text:'ok'};}};
  const engine=new ModelExecutor({...config,outputRetries:1},'deepseek',{deepseek:old},undefined,model);
  const req={role:'memory',signal:AbortSignal.timeout(1000),timeoutMs:1000,content:'{}',system:'test'};
  const pending=engine.run(config.profiles.deepseek.memory,req,()=>{throw new BridgeError('PROFILE_INVALID','invalid');});
  engine.refreshPi(model,{deepseek:current});
  response.resolve({text:'bad'});
  await assert.rejects(pending,{code:'PROFILE_INVALID'});
  assert.deepEqual(calls,['old']);
  assert.equal(await engine.run(config.profiles.deepseek.memory,req,r=>r.text),'ok');
  assert.deepEqual(calls,['old','new']);
});

test('queued drawing and research handles stay with the admitted model across route changes',async()=>{
  const calls=[];
  const provider={
    async complete(){calls.push('summary');return {text:'stale'};},
    async webFetch(){calls.push('fetch');return {};},
    async search(){calls.push('search');return [];},
    async generate(){calls.push('draw');return {image:Buffer.from('irrelevant')};},
  };
  const selection=target('deepseek','first',{search:true,imageGeneration:true});
  const router=new ModelRouter(config,'deepseek',{deepseek:provider},undefined,selection);
  const draw=router.drawingProvider(),web=router.researchTools('one');
  const signal=AbortSignal.timeout(2000);
  router.refreshPi({...selection,model:'next'},{deepseek:provider});
  assert.equal(draw.available(),false);
  await assert.rejects(draw.generate({prompt:'do not reroute'},signal),{code:'TOOL_POLICY_CHANGED'});
  await assert.rejects(web.search('private task',signal),{code:'TOOL_POLICY_CHANGED'});
  await assert.rejects(web.fetch('https://example.com',signal),{code:'TOOL_POLICY_CHANGED'});
  await assert.rejects(web.summarize('task',[],signal),{code:'TOOL_POLICY_CHANGED'});
  assert.deepEqual(calls,[]);
  assert.ok(router.drawingProvider().available());
});
