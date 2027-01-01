import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from '../../bin/node_modules/zod/index.js';
import { requestSchema } from '../../bin/bridge/protocol.js';
import { ToolRegistry, toolPolicy } from '../../bin/harness/tools.js';
import { Providers } from '../../bin/harness/providers.js';
import { createMainTools } from '../../bin/harness/main-tools.js';
import { toolProviders } from '../../bin/admin/tool-providers.js';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { SessionDocuments } from '../../bin/harness/documents/store.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { fixture } from './voice-fixture.mjs';
import { comfySettings } from './comfyui-fixture.mjs';
import { tool } from './tool-fixtures.mjs';
import { gate } from './role-fixtures.mjs';

const config=()=>({...loadConfig(new URL('../../config/harness.json',import.meta.url)),directWindowMs:0});
const groupId='qq:123:group:demo';
const input={kind:'direct',triggers:[{id:'a',groupId,userId:'alice',text:'hello',attachments:[],timestamp:Date.now()}]};
const controller=()=>({groupId,allowed:()=>true,signal:AbortSignal.timeout(2000),triggers:input.triggers});
const spec={name:'demo',description:'demonstration',parameters:{type:'object',properties:{}}};
const definition={name:'demo',description:spec.description,schema:z.strictObject({value:z.string().max(12)})};
const call={name:'demo',arguments:{value:'hello'}};

test('the generic JSONL contract rejects legacy flags, duplicate, excessive and invalid definitions',()=>{
  const params={provider:'deepseek',model:'demo',role:'main',messages:[{role:'user',content:'demo'}]};
  const parse=extra=>requestSchema.safeParse({id:'x',method:'complete',params:{...params,...extra}}).success;
  assert.ok(parse({tools:[spec]}));
  for (const bad of [{voiceTool:true},{scheduleTools:'initial'},{tools:[spec,spec]},
    {tools:Array.from({length:33},(_,i)=>({...spec,name:'x'+i}))},
    {tools:[{...spec,parameters:{type:'string'}}]},{tools:[{...spec,name:'bad name'}]}]) assert.equal(parse(bad),false);
});

test('one registered schema survives a supplier change, validates scoped calls and rejects old, cancelled or duplicate dispatch',async()=>{
  const executions=[],created=[];
  const backends=new Providers();
  for (const name of ['first','next']) backends.register(name,()=>{created.push(name);return async(args,ctx)=>{
    executions.push([name,args.value,ctx.groupId]);
    return {kind:'deliver',segments:[{type:'text',text:name}]};
  };});
  const registry=new ToolRegistry().register({...definition,title:'示例',execute:backends});
  assert.equal(registry.titles().demo,'示例');
  assert.deepEqual(registry.providerChoices({}).demo,['first','next']);
  const policy=toolPolicy.parse({providers:{demo:'first'}});
  const resolve=()=>registry.resolve(input,policy,'model');
  const first=resolve();
  assert.throws(()=>first.bind({...call,arguments:{value:'bad',groupId:'another'}}),{code:'INVALID_MAIN_SCHEMA'});
  const once=first.bind(call);
  assert.deepEqual(created,[]);
  await once.invoke(controller());
  await assert.rejects(once.invoke(controller()),{code:'INVALID_MAIN_SCHEMA'});
  const stale=first.bind(call);
  policy.providers.demo='next';
  await assert.rejects(stale.invoke(controller()),{code:'INVALID_MAIN_SCHEMA'});
  assert.deepEqual(resolve().specs,first.specs);
  await resolve().bind(call).invoke(controller());
  await assert.rejects(resolve().bind(call).invoke({...controller(),groupId:'other'}),{code:'QQ_DENIED'});
  await assert.rejects(resolve().bind(call).invoke({...controller(),signal:AbortSignal.abort()}),{name:'AbortError'});
  const old=resolve().bind(call);
  policy.byGroup[groupId]={deny:['demo']};
  assert.equal(resolve().specs,undefined);
  await assert.rejects(old.invoke(controller()),{code:'INVALID_MAIN_SCHEMA'});
  policy.byGroup[groupId]={allow:['demo']};
  policy.byModel.model={deny:['demo']};
  assert.equal(resolve().specs,undefined);
  delete policy.byModel.model;
  policy.providers.demo='missing';
  assert.equal(resolve().specs,undefined);
  assert.deepEqual(created,['first','next']);
  assert.deepEqual(executions,[['first','hello',groupId],['next','hello',groupId]]);
});

test('custom inline feedback is returned to Main once without a second tool grant or history leakage',async()=>{
  const cfg=config(),tools=createMainTools(),sent=[],requests=[];
  let n=0;
  tools.register({...definition,promptHint:'Only in first turn',execute:async(args,ctx)=>{
    n++;assert.equal(ctx.groupId,groupId);
    return {kind:'feedback',data:{result:args.value}};
  }});
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    if(r.role==='interest')return gate(true,'直接请求');
    requests.push(r);
    return requests.length===1 ? tool('demo',{value:'safe'}) : {text:'{"text":"done"}'};
  }}});
  const bot=new Harness(cfg,{models,tools,output:{async send(r){sent.push(r);}}});
  bot.receive({...input.triggers[0],mentionedBot:true});
  await bot.flush();
  assert.equal(n,1);
  assert.deepEqual(requests[0].tools.map(t=>t.name),['demo']);
  assert.match(requests[0].system,/Only in first turn/);
  assert.equal(requests[1].tools,undefined);
  assert.doesNotMatch(requests[1].system,/Only in first turn/);
  assert.deepEqual(JSON.parse(requests[1].content).toolFeedback,{name:'demo',data:{result:'safe'}});
  assert.equal(sent[0].segments[0].text,'done');
  assert.doesNotMatch(JSON.stringify(bot.mainHistories.get(groupId).snapshot()),/toolFeedback|safe/);
});

test('the host scopes native context tools to current sources and strips disabled tools, hints and metadata',async()=>{
  const cfg=config(),tools=createMainTools();
  cfg.tools.disabled=['reply_voice','schedule_create','schedule_list','web_research','draw'];
  const offered=tools.resolve({...input,voiceEnabled:true,scheduleEnabled:true,researchEnabled:true},cfg.tools,'model');
  assert.equal(offered.specs,undefined);
  assert.deepEqual(offered.hints,[]);
  assert.throws(()=>offered.bind({name:'inspect_image',arguments:{}}),{code:'INVALID_MAIN_SCHEMA'});
  const turn={...input,detailEnabled:true,ragEnabled:true,imageOptions:[{source:1,count:2,unavailable:[2]}],
    recentTopics:[{ref:'C01',topic:'example'}]};
  const lookup=tools.resolve(turn,cfg.tools,'model');
  assert.deepEqual(lookup.specs.map(t=>t.name).sort(),['inspect_image','recall_memory']);
  assert.ok(lookup.bind({name:'inspect_image',arguments:{source:1,images:[1],withMemory:true}}));
  assert.ok(lookup.bind({name:'recall_memory',arguments:{refs:['C01']}}));
  for(const args of [{userId:'other'},{refs:['C02']}])
    assert.throws(()=>lookup.bind({name:'recall_memory',arguments:args}),{code:'INVALID_MAIN_SCHEMA'});
  for(const args of [{source:1,images:[2]},{source:2,images:'all'}])
    assert.throws(()=>lookup.bind({name:'inspect_image',arguments:args}),{code:'INVALID_MAIN_SCHEMA'});
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    assert.equal(r.tools,undefined);
    assert.doesNotMatch(r.system,/reply_voice|schedule_create|web_research/);
    assert.equal(JSON.parse(r.content).voiceReply,undefined);
    return {text:'{"text":"ok"}'};
  }}});
  await models.ask('main',{...input,voiceEnabled:true,scheduleEnabled:true,researchEnabled:true},controller().signal);
});

test('hot-swapping loopback speech and search preserves tool inputs without falling back to another provider',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-tool-services-'));
  const calls=[];
  const local=createServer(async(req,res)=>{
    if(req.url==='/v1/models')return res.end('{"data":[{"id":"qwen3-tts","root":"fixture-Base"}]}');
    if(req.url==='/v1/audio/voices')return res.end('{"voices":["demo"]}');
    if(req.url.startsWith('/search?')){
      calls.push(req.url);
      return res.end(JSON.stringify({padding:'x'.repeat(400000),results:[null,{title:null,url:'https://bad.example.org'},
        {title:'bad',url:'http://127.0.0.1/test'},
        {title:'docs',url:'https://example.org/page'}]}));
    }
    let body='';
    for await(const bytes of req)body+=bytes;
    calls.push(JSON.parse(body));
    res.end(fixture());
  });
  local.listen(0,'127.0.0.1');
  await once(local,'listening');
  t.after(()=>{local.closeAllConnections();local.close();rmSync(root,{force:true,recursive:true});});
  const {port}=local.address();
  writeFileSync(join(root,'voice.local.json'),JSON.stringify({enabled:true,port,voice:'demo',
    profiles:{'openai-compatible':{port,model:'demo-tts',voice:'demo'}}}));
  writeFileSync(join(root,'search.local.json'),JSON.stringify({searxng:{port}}));
  const cfg=config(),router={researchTools:()=>({
    search:async()=>[{url:'https://example.org/pi'}],
    fetch:async url=>({url,title:'docs',content:'public'}),
    summarize:async(_,pages)=>pages[0].url,
  })};
  const {voice,webAgent}=toolProviders(root,cfg,router,true);
  const say=()=>voice.synthesize('test',controller().signal);
  const search=()=>webAgent.run(groupId,{prompt:'public goal'},controller().signal,()=>true,()=>{});
  await say();
  assert.equal(calls[0].task_type,'Base');
  assert.equal((await search()).summary,'https://example.org/pi');
  cfg.tools.providers={reply_voice:'openai-compatible',web_research:'searxng'};
  await say();
  assert.deepEqual(calls[1],{model:'demo-tts',voice:'demo',input:'test',response_format:'wav'});
  assert.equal((await search()).summary,'https://example.org/page');
  assert.equal(calls[2],'/search?format=json&q=public+goal');
  cfg.tools.providers={reply_voice:'unknown',web_research:'unknown'};
  await assert.rejects(say(),{code:'VOICE_SERVICE'});
  assert.equal((await search()).status,'failed');
  assert.equal(calls.length,3);
});

test('failed optional services stay isolated and selected providers never fall back',t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-failed-services-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const cfg=config();
  const provider={generate:async()=>Buffer.alloc(0)};
  const router={drawingProvider:()=>provider,researchTools:()=>({search:async()=>[]})};
  writeFileSync(join(root,'comfyui.json'),JSON.stringify(comfySettings(0)));
  writeFileSync(join(root,'search.local.json'),JSON.stringify({searxng:{port:0}}));
  const {drawings,webAgent,failures,reload}=toolProviders(root,cfg,router,true);
  assert.deepEqual(failures().map(f=>f.id),['searxng','comfyui']);
  assert.equal(drawings.providers.resolve('pi'),provider);
  assert.ok(webAgent.providerIds().includes('pi'));
  cfg.tools.providers={draw:'comfyui.demo',web_research:'searxng'};
  assert.equal(drawings.providers.resolve(drawings.defaultId),undefined);
  assert.equal(webAgent.bind(groupId,false).valid(),false);
  writeFileSync(join(root,'search.local.json'),JSON.stringify({searxng:{port:8080}}));
  reload('search');
  assert.equal(webAgent.bind(groupId,false).valid(),true);
  assert.deepEqual(failures().map(f=>f.id),['comfyui']);
  writeFileSync(join(root,'comfyui.json'),JSON.stringify(comfySettings(8188)));
  const repaired=toolProviders(root,cfg,router,true);
  assert.deepEqual(repaired.failures(),[]);
  assert.equal(repaired.drawings.named.get('demo'),cfg.tools.providers.draw);
  assert.equal(typeof repaired.drawings.providers.resolve(cfg.tools.providers.draw).generate,'function');
});

test('drawing provider selection changes dynamically, keeps grants, dimensions and receipt order',async()=>{
  const cfg=config(),jobs=[],sent=[],declarations=[];
  const model='local';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
  const service=id=>({generate:async req=>{jobs.push([id,req.prompt,req.model]);return png;}});
  const providers=new Providers().register('pi',()=>service('pi')).register('comfyui.local',()=>({
    ...service('local'),prepare:async prompt=>{
      assert.equal(prompt,'1024x1024 red flower');
      return {prompt:'red flower',size:{width:1024,height:1024}};
    },
  }));
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    if(r.role==='interest')return gate(true,'直接请求');
    if(JSON.parse(r.content).stage)return {text:'{"text":"done"}'};
    declarations.push(r.tools);
    if(!r.tools)return {text:'{"text":"unavailable"}'};
    return tool('draw',{mode:'generate',prompt:'red flower',source:0,acknowledgement:'drawing'});
  }}});
  const host=new Harness(cfg,{models,draw:{providers,get defaultId(){return cfg.tools.providers.draw;},
    named:new Map([[model,'comfyui.local']])},
    output:{async send(reply){sent.push(reply);return {id:'reply'+sent.length};}}});
  const ask=async (id,authorized)=>{
    host.receive({...input.triggers[0],id,mentionedBot:true},undefined,{registered:()=>authorized});
    await host.flush();
  };
  await ask('first',false);
  cfg.tools.providers.draw='comfyui.local';
  await ask('denied',false);
  await ask('second',true);
  assert.deepEqual(jobs,[['pi','red flower',undefined],['local','red flower','local']]);
  assert.deepEqual(declarations[0],declarations[2]);
  assert.equal(declarations[1],undefined);
  assert.deepEqual(sent.filter(r=>r.replyToId==='second').map(r=>r.sequence),[1,2]);
  assert.equal(sent.at(-2).segments[0].text,'drawing');
});

test('deferred work owns its timeout after queueing, cannot replay and still observes revocation',async t=>{
  const foreground=new AbortController();
  const ctx={...controller(),signal:foreground.signal};
  const clocks=[];
  t.mock.method(AbortSignal,'timeout',ms=>{
    assert.equal(ms,250);
    const clock=new AbortController();
    clocks.push(clock);
    return clock.signal;
  });
  const policy=toolPolicy.parse({});
  let runs=0;
  const spec={...definition,timeoutMs:250,execute:()=>({
    kind:'defer',name:'later',acknowledgement:'ack',run:async signal=>{
      signal.throwIfAborted();
      runs++;
      if (runs===2) clocks.at(-1).abort(new DOMException('expired','TimeoutError'));
      return [{type:'text',text:'complete'}];
    },
  })};
  for (const timeoutMs of [-1,0,1.2,300001,Infinity])
    assert.throws(()=>new ToolRegistry().register({...spec,timeoutMs}),/timeout/);
  const registry=new ToolRegistry().register(spec);
  const start=()=>registry.resolve(input,policy,'test').bind(call).invoke(ctx);
  const a=await start(),b=await start(),c=await start(),d=await start();
  for (const clock of clocks) clock.abort();
  foreground.abort();
  const worker=new AbortController();
  assert.deepEqual(await a.run(worker.signal,()=>{}),[{type:'text',text:'complete'}]);
  await assert.rejects(a.run(worker.signal,()=>{}),{code:'INVALID_MAIN_SCHEMA'});
  await assert.rejects(b.run(worker.signal,()=>{}),{name:'TimeoutError'});
  await assert.rejects(c.run(AbortSignal.abort(),()=>{}),{name:'AbortError'});
  policy.disabled=['demo'];
  await assert.rejects(d.run(worker.signal,()=>{}),{code:'INVALID_MAIN_SCHEMA'});
  assert.equal(runs,2);
});

test('tool registration and per-request limits are independent and checked after policy filtering',()=>{
  const registry=new ToolRegistry();
  const add=i=>registry.register({...definition,name:'tool'+i,execute:()=>{},internal:i>=33});
  for (let i=0;i<64;i++) add(i);
  assert.throws(()=>add(64),/full/);
  const policy=toolPolicy.parse({});
  assert.throws(()=>registry.resolve(input,policy,'model'),{code:'TOOL_LIMIT'});
  policy.disabled=['tool0'];
  assert.equal(registry.resolve(input,policy,'model').specs.length,32);
  assert.equal(registry.resolve(input,policy,'model',true).specs.length,31);
});

for (const phase of ['followUp','scheduled']) for (const kind of ['deliver','feedback','defer'])
  test(phase+' consumes a custom '+kind+' result once without another receipt or recursive tool',async()=>{
    const cfg=config(),sent=[],saved=[],calls=[];
    let runs=0;
    const segments=[{type:'text',text:kind}];
    const tools=createMainTools().register({...definition,phases:[phase],execute:()=>{
      runs++;
      if (kind==='deliver') return {kind,segments};
      if (kind==='feedback') return {kind,data:{summary:'verified'}};
      return {kind,name:'queued',acknowledgement:'unexpected second receipt',run:async()=>segments};
    }});
    const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
      if (req.role==='interest')return gate(true,'直接请求',true);
      const data=JSON.parse(req.content);
      if (phase==='followUp' && req.tools?.some(t=>t.name==='recall_memory')) return tool('recall_memory',{});
      calls.push({data,specs:req.tools});
      if (data.toolFeedback) return {text:'{"text":"feedback"}'};
      return tool('demo',{value:'ok'});
    }}});
    const host=new Harness(cfg,{models,tools,profiles:{async get(){return 'profile';}},
      output:{async send(r){sent.push(r);}}});
    if (phase==='scheduled') {
      await host.runScheduled({kind:'agent',groupId,id:'timer',text:'task'},controller().signal,s=>saved.push(s));
      assert.deepEqual(saved,[kind]);
    } else {
      host.receive({...input.triggers[0],mentionedBot:true});
      await host.flush();
      assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
    }
    assert.equal(runs,1);
    assert.equal(calls.length,kind==='feedback'?2:1);
    assert.deepEqual(calls[0].specs.map(t=>t.name),['demo']);
    if (kind==='feedback') {
      assert.equal(calls[1].specs,undefined);
      assert.deepEqual(calls[1].data.toolFeedback,{name:'demo',data:{summary:'verified'}});
    }
    assert.equal(sent.length,phase==='scheduled'?1:2);
    assert.deepEqual(sent.at(-1).segments,segments);
  });

test('Main model restrictions apply before gate hints, internal retrieval, and drawing commands',async()=>{
  const cfg=config(),effects=[],requests=[],sent=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    requests.push({role:req.role,system:req.system,tools:req.tools,data:JSON.parse(req.content)});
    if(req.role==='interest')return {text:JSON.stringify({reply:true,reason:'直接请求',needRag:true,profileHints:[0],
      imageQuery:{source:1,images:'all',intent:'detail'}})};
    return {text:'{"text":"done"}'};
  }}});
  cfg.tools.byModel[models.mainModelKey]={deny:['draw','web_research','inspect_image','recall_memory','schedule_create','schedule_list']};
  const bot=new Harness(cfg,{models,profileEnabled:()=>true,profileHint:()=>effects.push('hint'),
    profiles:{get:async()=>effects.push('profile')},search:{search:async()=>effects.push('search')},
    inspect:async()=>effects.push('inspect'),research:async()=>effects.push('web'),
    draw:{codex:{generate:async()=>effects.push('draw')}},
    output:{async send(r){sent.push(r);}}});
  bot.receive({...input.triggers[0],mentionedBot:true,attachments:[{id:'photo',kind:'image'}]});
  await bot.flush();
  bot.receive({...input.triggers[0],id:'cmd',text:'/draw test'});
  await bot.flush();
  assert.deepEqual(effects,[]);
  assert.deepEqual(requests.map(r=>r.role),['interest','main']);
  assert.equal(requests[0].data.imageOptions,undefined);
  assert.doesNotMatch(requests[0].system,/imageOptions|明确请你查网页|生成图片/);
  assert.equal(requests[1].tools,undefined);
  assert.equal(sent.length,1);
});

test('an invalid initial voice choice recovers in place, with independent ports and no cross-protocol fallback',async t=>{
  const {localVoice}=await import('../../bin/admin/local-voice.js');
  const root=mkdtempSync(join(tmpdir(),'pot-tts-port-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const calls=[];
  async function start(id) {
    const server=createServer(async(req,res)=>{
      calls.push([id,req.url]);
      if(req.url==='/v1/models')return res.end('{"data":[{"id":"qwen3-tts","root":"voice-Base"}]}');
      if(req.url==='/v1/audio/voices')return res.end('{"voices":["first"]}');
      let raw='';
      for await(const part of req)raw+=part;
      calls.at(-1).push(JSON.parse(raw).voice);
      res.end(fixture());
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>server.close());
    return server.address().port;
  }
  const port=await start('qwen'),second=await start('compatible');
  const file=join(root,'voice.local.json');
  const base={enabled:true,port,voice:'first'};
  writeFileSync(file,JSON.stringify(base));
  const single=localVoice(file,()=>'openai-compatible');
  assert.equal(single.available(),false);
  await assert.rejects(single.synthesize('test',controller().signal),{code:'VOICE_SERVICE'});
  assert.deepEqual(calls,[]);
  writeFileSync(file,JSON.stringify({...base,profiles:{'openai-compatible':{port:second,voice:'second'}}}));
  let selected='absent';
  const voice=localVoice(file,()=>selected);
  assert.equal(voice.available(),false);
  selected='qwen3-tts';
  assert.equal(voice.available(),true);
  await voice.synthesize('first call',controller().signal);
  selected='openai-compatible';
  await voice.synthesize('next call',controller().signal);
  assert.deepEqual(calls,[['qwen','/v1/models'],['qwen','/v1/audio/voices'],['qwen','/v1/audio/speech','first'],
    ['compatible','/v1/audio/speech','second']]);
});

test('missing search config suppresses the tool and rejects selection until an available provider is chosen',async t=>{
  const {Research}=await import('../../bin/admin/session/research.js');
  const root=mkdtempSync(join(tmpdir(),'pot-provider-config-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'voice.local.json'),JSON.stringify({enabled:false,port:8091,voice:''}));
  const cfg=config(),calls=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    calls.push(r);
    if(r.role==='interest') return gate(true,'直接请求');
    return {text:'{"text":"done"}'};
  }}});
  models.researchTools=()=>({search:async()=>[]});
  cfg.tools.providers.web_research='searxng';
  const {webAgent}=toolProviders(root,cfg,models,true);
  assert.deepEqual(webAgent.providerIds(),['pi']);
  const research=new Research({},models,webAgent);
  const bot=new Harness(cfg,{models,...research.forSession(true,()=>true),output:{async send(){}}});
  const ask=async id=>{bot.receive({...input.triggers[0],id,mentionedBot:true});await bot.flush();};
  await ask('before');
  assert.equal(calls[1].tools,undefined);
  assert.doesNotMatch(calls[0].system,/明确请你查网页/);
  cfg.tools.providers.web_research='pi';
  await ask('after');
  assert.deepEqual(calls.at(-1).tools.map(t=>t.name),['web_research']);
});

test('a default model without reference support never advertises an edit or asks for a re-upload',async()=>{
  const cfg=config(),requests=[],sent=[];
  const model='local';
  cfg.tools.providers.draw='comfyui.local';
  const providers=new Providers().register('comfyui.local',()=>({
    supportsReference:false,prepare:()=>assert.fail('unsupported edit'),generate:()=>assert.fail('unexpected drawing'),
  }));
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    if (r.role==='interest') return gate(true,'直接请求');
    requests.push(r);
    return {text:'{"text":"不支持改图"}'};
  }}});
  const host=new Harness(cfg,{models,draw:{providers,defaultId:'comfyui.local',named:new Map([[model,'comfyui.local']])},
    output:{async send(r){sent.push(r);}}});
  const access={registered:()=>true,referenceKind:'quote',loadReference:()=>assert.fail('unexpected download')};
  host.receive({...input.triggers[0],id:'a',mentionedBot:true,text:'帮我改图'},undefined,access);
  await host.flush();
  assert.equal(requests[0].tools,undefined);
  assert.deepEqual(JSON.parse(requests[0].content).unsupportedEdits,[0]);
  assert.match(requests[0].system,/不支持改图/);
  host.receive({...input.triggers[0],id:'cmd',text:'/draw test'},undefined,access);
  await host.flush();
  assert.match(sent.at(-1).segments[0].text,/不支持改图/);
  assert.doesNotMatch(sent.at(-1).segments[0].text,/重新/);
});

test('drawing mode must match the host-verified reference state',()=>{
  const tools=createMainTools(),policy=toolPolicy.parse({});
  const bind=(reference,mode)=>tools.resolve({...input,drawEnabled:true,
    drawOptions:[{source:0,reference}]},policy,'model').bind(tool('draw',{
      source:0,mode,prompt:'fixture',acknowledgement:'我来画',
    }).toolCall);
  assert.doesNotThrow(()=>bind('none','generate'));
  assert.doesNotThrow(()=>bind('current','edit'));
  assert.doesNotThrow(()=>bind('quote','edit'));
  assert.doesNotThrow(()=>bind('missing','edit'));
  assert.doesNotThrow(()=>bind('multiple','edit'));
  for(const [reference,mode] of [['none','edit'],['current','generate'],['quote','generate'],
    ['missing','generate'],['multiple','generate']])
    assert.throws(()=>bind(reference,mode),{code:'INVALID_MAIN_SCHEMA'});
});

test('changing the default provider during preflight does not cancel an explicit named command',async()=>{
  const cfg=config(),started=Promise.withResolvers(),release=Promise.withResolvers(),jobs=[];
  const endpoint={
    async prepare(prompt){started.resolve();await release.promise;return {prompt,size:{width:640,height:640}};},
    async generate(req){jobs.push(req.model);return Buffer.from('89504e470d0a1a0a','hex');},
  };
  const host=new Harness(cfg,{models:new ModelRouter(cfg,'deepseek',{}),
    draw:{endpoints:new Map([['demo',endpoint]])},output:{async send(){}}});
  host.receive({...input.triggers[0],text:'/draw #demo 640x640 sky'},undefined,{registered:()=>true});
  await started.promise;
  cfg.tools.providers.draw='comfyui.other';
  release.resolve();
  await host.flush();
  assert.deepEqual(jobs,['demo']);
});

test('direct tool settings save preserves allow rules, scopes changes and clears the provider override',async t=>{
  const {ToolSettings}=await import('../../bin/admin/tool-settings.js');
  const {readFileSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'pot-tools-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'harness.json'),key='b'.repeat(64);
  const policy=toolPolicy.parse({providers:{reply_voice:'qwen3-tts'},byGroup:{[groupId]:{allow:['reply_voice','draw']}}});
  writeFileSync(file,JSON.stringify({tools:policy,extra:'keep'}));
  const manager=new ToolSettings(policy,file,()=>[{key,groupId}],()=>({reply_voice:['qwen3-tts']}));
  const change={version:manager.snapshot().version,disabled:['draw'],group:key};
  assert.throws(()=>manager.save({...change,providers:{reply_voice:''}}));
  assert.throws(()=>manager.save({...change,outboundReview:true}));
  manager.save(change);
  assert.deepEqual(policy.byGroup[groupId],{allow:['reply_voice','draw'],deny:['draw']});
  assert.deepEqual(policy.disabled,[]);
  assert.throws(()=>manager.save(change),/已变化/);
  const version=manager.snapshot().version;
  assert.throws(()=>manager.save({version,disabled:[],providers:{reply_voice:'not-enabled'}}));
  manager.save({version,disabled:[],providers:{reply_voice:''},outboundReview:true});
  assert.equal(manager.snapshot().outboundReview,true);
  assert.deepEqual(policy.providers,{});
  assert.deepEqual(JSON.parse(readFileSync(file)),{tools:policy,extra:'keep'});
});

test('non-cooperative tools release foreground and worker slots on timeout without late delivery', {timeout:3000},async t=>{
  const late=Promise.withResolvers();
  const foreground=Promise.withResolvers();
  const fired=[];
  const controllers=[];
  const ctx=controller();
  t.mock.method(AbortSignal,'timeout',()=>{
    const abort=new AbortController();
    controllers.push(abort);
    return abort.signal;
  });
  const registry=new ToolRegistry().register({...definition,timeoutMs:500,execute:({value})=>{
    if (value==='slow') return foreground.promise;
    return {kind:'defer',name:'test',acknowledgement:'ok',run:async(_,progress)=>{
      await late.promise;
      progress('sending');
      return [];
    }};
  }});
  const bind=value=>registry.resolve(input,toolPolicy.parse({}),'m').bind({name:'demo',arguments:{value}});
  const first=assert.rejects(bind('slow').invoke(ctx),{name:'TimeoutError'});
  controllers.at(-1).abort(new DOMException('timeout','TimeoutError'));
  await first;
  const task=await bind('worker').invoke(ctx);
  const worker=assert.rejects(task.run(ctx.signal,step=>fired.push(step)),{name:'TimeoutError'});
  controllers.at(-1).abort(new DOMException('timeout','TimeoutError'));
  await worker;
  foreground.reject(Error('late rejection'));
  late.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(fired,[]);
});

test('a changed model rechecks queued internal work and strips previously acquired evidence',async()=>{
  const cfg=config(),requests=[],lookups=[];
  const A={provider:'deepseek',model:'a',reasoning:'none',images:true,ready:true,search:false};
  const B={...A,model:'b'};
  cfg.tools.byModel['deepseek/b']={deny:['recall_memory','inspect_image','web_research']};
  const providers={deepseek:{async complete(req,target){
    if(req.role==='interest')return gate(true,'直接请求',true);
    requests.push([target.model,req.content]);
    if(target.model==='a') return tool('recall_memory',{});
    return {text:'{"text":"ok"}'};
  }}};
  const models=new ModelRouter(cfg,'deepseek',providers,undefined,A);
  const block=Promise.withResolvers();
  const bot=new Harness(cfg,{models,profiles:{get:async()=>{lookups.push(true);return 'sensitive';}},
    output:{async send(){}}});
  bot.background.schedule('direct',groupId,[],async()=>{await block.promise;return 'observed';});
  bot.receive({...input.triggers[0],mentionedBot:true});
  await bot.scheduler.idle();
  assert.ok(bot.background.pendingCount);
  models.refreshPi(B,providers);
  block.resolve();
  await bot.flush();
  assert.deepEqual(lookups,[]);
  await models.ask('main',{...input,detailEnabled:true,profileEnabled:true,profile:'sensitive',
    detail:{basis:'sensitive'},evidence:[{text:'sensitive',sourceIds:['msg']}],
    web:{summary:'sensitive',sources:[]}},controller().signal);
  assert.deepEqual(requests.map(r=>r[0]),['a','b']);
  assert.doesNotMatch(JSON.stringify(requests),/sensitive/);
});

test('management tool grants are confined to the requested schedule mutation',()=>{
  const tools=createMainTools().register({...definition,phases:['schedule'],execute:()=>assert.fail()});
  const turn={...input,scheduleEnabled:true,scheduleFeedback:{action:'list',purpose:'cancel'}};
  const policy=toolPolicy.parse({});
  assert.deepEqual(tools.resolve(turn,policy,'m').specs.map(t=>t.name),['schedule_cancel']);
  for (const action of ['create','cancel','update','result'])
    assert.equal(tools.resolve({...turn,scheduleFeedback:{action}},policy,'m').specs,undefined);
});

test('direct page reading does not require search and a queued query never changes provider',async()=>{
  const cfg=config(),sent=[],calls=[],requests=[];
  const url='https://example.org/docs';
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    if (req.role==='interest')return gate(true,'直接请求');
    const data=JSON.parse(req.content);
    requests.push(req.tools?.map(t=>t.name));
    if (data.web || !req.tools)return {text:'{"text":"ok"}'};
    return tool('web_research',{prompt:'public docs',...(data.triggerIds[0]==='url' && {url})});
  }}});
  let available=false;
  const bot=new Harness(cfg,{models,researchAvailable:direct=>direct || available,
    research:async(_,task)=>{calls.push(task);return {status:'empty',sources:[]};},
    output:{async send(r){sent.push(r);}}});
  const ask=(id,text)=>bot.receive({...input.triggers[0],id,text,mentionedBot:true});
  ask('no','hello');
  await bot.flush();
  ask('url','read '+url);
  await bot.flush();
  assert.deepEqual(requests,[undefined,['web_research'],undefined]);
  assert.deepEqual(calls,[{prompt:'public docs',url}]);
  const block=Promise.withResolvers();
  bot.background.schedule('direct',groupId,[],async()=>{await block.promise;return 'observed';});
  available=true;
  ask('queued','lookup');
  await bot.scheduler.idle();
  cfg.tools.providers.web_research='searxng';
  block.resolve();
  await bot.flush();
  assert.equal(calls.length,1);
  assert.match(sent.at(-1).segments[0].text,/切换/);
});

test('/tool follows live registry and scope without model work, argument echo or chat history',async t=>{
  const cfg=config(),sent=[];
  let calls=0,voice=false,allow=true;
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(){calls++;throw Error();}}});
  const tools=createMainTools()
    .register({...definition,title:'自定义能力',execute:()=>assert.fail()})
    .register({...definition,name:'hidden',title:'内部功能',internal:true,execute:()=>assert.fail()});
  cfg.tools.disabled=['reply_sticker'];
  cfg.tools.byGroup[groupId]={deny:['web_research','recall_memory']};
  cfg.tools.byModel[models.mainModelKey]={deny:['draw']};
  const host=new Harness(cfg,{models,tools,canReply:()=>allow,
    voice:{available:()=>voice},inspect:async()=>assert.fail(),detailReady:()=>true,
    inputReady:kind=>kind==='image',documents:new SessionDocuments(async()=>assert.fail()),research:async()=>assert.fail(),
    researchAvailable:direct=>!!direct,output:{async send(r){sent.push(r.segments[0].text);}}});
  t.after(()=>host.stop());
  const command=(id,scope=groupId,text='/tool')=>host.receive({id,groupId:scope,userId:'alice',text,mentionedBot:true});
  command('a',groupId,'<@123> /TOOL');
  assert.equal(command('a').status,'duplicate');
  await host.flush();
  assert.match(sent[0],/【可用】.*聊天.*自动复读.*图片识别/);
  assert.match(sent[0],/【暂不可用】.*语音转写.*语音回复/);
  assert.match(sent[0],/【需图片】原图补查/);
  assert.match(sent[0],/【需附件】读取本人附件/);
  assert.match(sent[0],/自定义能力/);
  assert.doesNotMatch(sent[0],/内部功能|联网检索|查阅记忆|画像|绘图|表情包|untrusted|alice|qq:|127\./);
  voice=true;
  command('b','qq:123:friend:alice');
  await host.flush();
  assert.match(sent[1],/【可用】.*语音回复/);
  assert.match(sent[1],/【仅直链】联网检索/);
  assert.doesNotMatch(sent[1],/群记录|群内 @|画像|自动复读/);
  command('c',groupId,'/help');
  await host.flush();
  assert.match(sent[2],/\/tool/);
  command('arg',groupId,'/tool untrusted');
  await host.flush();
  assert.equal(sent[3],'用法 /tool');
  allow=false;
  command('d');
  await host.flush();
  assert.equal(sent.length,4);
  assert.equal(calls,0);
  assert.equal(host.gateHistories.size+host.mainHistories.size,0);
  assert.equal(host.messages.get(groupId,'a'),undefined);
});

test('a turn offering every initial built-in can also declare an extension through JSONL',()=>{
  const turn={
    ...input,triggers:[{...input.triggers[0],text:'读一下 https://b23.tv/abcd'}],
    scheduleEnabled:true,historyEnabled:true,fuzzyEnabled:true,profileEnabled:true,profileRead:true,
    voiceEnabled:true,mentionOptions:[{source:0}],stickerEnabled:true,
    drawEnabled:true,drawOptions:[{source:0,reference:'none'}],shareEnabled:true,researchEnabled:true,
    documentEnabled:true,documentOptions:[{generated:true}],detailEnabled:true,
    imageOptions:[{source:1,count:1}],ragEnabled:true,
  };
  const tools=createMainTools().register({...definition,execute:()=>assert.fail()});
  const {specs}=tools.resolve(turn,toolPolicy.parse({}),'model');
  assert.equal(specs.length,18);
  assert.ok(specs.some(s=>s.name==='demo'));
  assert.ok(requestSchema.safeParse({id:'tools',method:'complete',params:{
    provider:'deepseek',model:'demo',role:'main',messages:[{role:'user',content:'demo'}],tools:specs,
  }}).success);
});

test('/tool status distinguishes a rate-limited gate from direct private text',async t=>{
  const cfg=config(),sent=[];
  const target={provider:'deepseek',model:'chat',ready:true,reasoning:'none',images:false,search:false};
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{complete:()=>assert.fail('unexpected model call')}},
    undefined,{...target,agents:{interest:{...target,model:'gate'}}});
  models.engine.bindings.noteFailure('deepseek','RATE_LIMITED',undefined,'interest','gate');
  assert.ok(models.roleReady('main'));
  assert.ok(!models.roleReady('interest'));
  const host=new Harness(cfg,{models,output:{async send(r){sent.push(r.segments[0].text);}}});
  t.after(()=>host.stop());
  for (const scope of ['qq:123:group:test','qq:123:friend:user']) {
    host.receive({id:'status',groupId:scope,userId:'alice',text:'/tool status'});
    await host.flush();
  }
  assert.match(sent[0],/【暂不可用】聊天/);
  assert.match(sent[1],/【仅简单文字】聊天/);
});

test('explicit provider names are bound to the capabilities advertised by Pi and fail closed after rotation',t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-catalog-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'voice.local.json'),'{"enabled":false}');
  writeFileSync(join(root,'comfyui.json'),JSON.stringify({
    port:8188,timeoutSeconds:600,baseScale:1,refineScale:1.25,refineDenoise:0.3,upscale:1.5,models:{},
  }));
  const cfg=config();
  cfg.tools.providers={draw:'chatgpt-image',web_research:'chatgpt-search'};
  const provider={webFetch:async()=>assert.fail(),search:async()=>assert.fail(),generate:async()=>assert.fail()};
  const target={provider:'openai-codex',model:'test',reasoning:'none',ready:true,images:true,
    imageGeneration:true,drawingPlugin:'chatgpt-image',search:true,searchPlugin:'chatgpt-search'};
  const router=new ModelRouter(cfg,'deepseek',{'openai-codex':provider},undefined,target);
  const {drawings,webAgent}=toolProviders(root,cfg,router,true);
  const active=drawings.providers.resolve(drawings.defaultId);
  assert.ok(active.available());
  assert.ok(webAgent.providerIds().includes('chatgpt-search'));
  assert.ok(!webAgent.providerIds().includes('deepseek-search'));
  router.refreshPi({...target,provider:'deepseek',drawingPlugin:undefined,imageGeneration:undefined,
    searchPlugin:'deepseek-search'},{deepseek:provider});
  assert.ok(!active.available());
  assert.equal(drawings.providers.resolve(drawings.defaultId),undefined);
  assert.ok(!webAgent.providerIds().includes('chatgpt-search'));
  assert.ok(webAgent.providerIds().includes('deepseek-search'));
  assert.ok(webAgent.providerIds().includes('pi'));
});

test('/tool status keeps host features but hides actions unavailable to a text-only main model',async t=>{
  const cfg=config(),sent=[],requests=[];
  const target={provider:'deepseek',model:'plain',ready:true,reasoning:'none',images:false,search:false,tools:false};
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    requests.push([req.role,req.tools?.length??0]);
    return {text:JSON.stringify(req.role==='interest'?{reply:true,interestScore:10}:{text:'回答'})};
  }}},undefined,target);
  const host=new Harness(cfg,{models,output:{async send(r){sent.push(r.segments[0].text);}}});
  t.after(()=>host.stop());
  const groupId='qq:123:group:test';
  host.receive({id:'status',groupId,userId:'alice',text:'/tool status'});
  await host.flush();
  assert.match(sent[0],/【可用】.*聊天.*自动复读/);
  assert.doesNotMatch(sent[0],/【可用】[^\n]*群内 @ 回复/);
  host.receive({id:'ask',groupId,userId:'alice',text:'问题',mentionedBot:true});
  await host.flush();
  assert.deepEqual(requests,[['interest',0],['main',0]]);
});

test('a drawing model can opt out of session IDs and cache routing telemetry',async()=>{
  const cfg=config(),calls=[],usage=[];
  const target={provider:'example',model:'draw',ready:true,reasoning:'none',images:false,search:false,
    imageGeneration:true,sessionCache:false};
  const models=new ModelRouter(cfg,'deepseek',{example:{async generate(_model,_prompt,_image,_signal,id){
    calls.push(id);return {image:Buffer.from('fixture')};
  }}},e=>usage.push(e),target);
  const draw=models.drawingProvider();
  for(const id of [undefined,'provided']) await draw.generate({prompt:'test',groupId:'g'},AbortSignal.timeout(500),id);
  assert.deepEqual(calls,[undefined,undefined]);
  assert.deepEqual(usage.map(e=>e.routing),[undefined,undefined]);
});

test('model names containing slashes cannot inherit another provider’s tool restrictions',async()=>{
  const {permitted}=await import('../../bin/harness/tool-policy.js');
  const rule=toolPolicy.parse({byModel:{'openai/gpt-oss-120b':{deny:['draw']},
    'groq/openai/gpt-oss-120b':{deny:['reply_voice']},
    'pi/groq/openai/gpt-oss-120b':{deny:['web_research']}}});
  const legacy={provider:'groq',model:'openai/gpt-oss-120b'};
  assert.ok(permitted(rule,'g','draw','groq/openai/gpt-oss-120b'));
  for (const target of [legacy,{...legacy,bridge:'pi'}]){
    assert.ok(permitted(rule,'g','draw',target));
    assert.equal(permitted(rule,'g','reply_voice',target),false);
    assert.equal(permitted(rule,'g','web_research',target),!target.bridge);
  }
});

for (const kind of ['card','image']) test('public verification after '+kind+' exposes only a single sanitized search',async t=>{
  const cfg=config(),queries=[],sent=[],calls=[];
  const url='https://www.bilibili.com/video/BV1xx411c7mD';
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    if (req.role==='interest')return gate(true,'直接请求',false,9);
    calls.push(req.tools?.map(item=>item.name));
    if (data.toolFeedback?.name==='verify_public')return {text:'{"text":"核对完毕"}'};
    if (data.toolFeedback || data.imageDetail)return tool('verify_public',{keywords:'Python SyntaxError secret 20261230'});
    return kind==='card' ? tool('parse_share_card',{url}) : tool('inspect_image',{source:1,images:[1]});
  }}});
  const host=new Harness(cfg,{models,output:{async send(reply){sent.push(reply);}},
    readCard:async()=>({title:'Python SyntaxError',author:'secret',site:'bili',url}),
    inspect:async()=>({status:'observed',basis:'Python SyntaxError secret 20261230'}),
    research:async(group,request)=>{queries.push(request);return {status:'found',sources:[],summary:'查到语法错误'};}});
  t.after(()=>host.stop());
  host.receive({...input.triggers[0],mentionedBot:true,text:'联网核实一下 '+(kind==='card'?url:'截图'),
    attachments:kind==='card'?[]:[{kind:'image',id:'photo'}]});
  await host.flush();
  assert.deepEqual(queries,[{prompt:'Python SyntaxError'}]);
  assert.deepEqual(calls.slice(1),[['verify_public'],undefined]);
  assert.deepEqual(sent.map(reply=>reply.sequence),[1,2]);
});

test('manual activities are room-bound and participation requires the author’s exact instruction',async t=>{
  const {Activities}=await import('../../bin/harness/activities.js');
  const dir=mkdtempSync(join(tmpdir(),'pot-activity-'));
  const activities=new Activities(join(dir,'events.db'),()=>{});
  const room='ob11:1:group:2';
  const id=activities.create(room,{kind:'poll',title:'日期',options:['周一','周二']});
  const cfg=config();
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,9);
    return tool('group_activity',{action:'join',id,choice:2});
  }}});
  const host=new Harness(cfg,{models,activities,output:{async send(){}}});
  t.after(async()=>{await host.stop();activities.close();rmSync(dir,{recursive:true,force:true});});
  const ask=async(key,text)=>{host.receive({...input.triggers[0],groupId:room,id:key,text,mentionedBot:true});await host.flush();};
  await ask('a','看看投票');
  assert.deepEqual(activities.list(room)[0].detail.counts,[0,0]);
  await ask('b','投票 #'+id+' 2');
  await ask('c','投票 #'+id+' 2');
  assert.deepEqual(activities.list(room)[0].detail.counts,[0,1]);
  assert.deepEqual(activities.list('other'),[]);
  const {sourceKey}=await import('../../bin/shared/storage.js');
  activities.withdraw(room,[sourceKey(room,'c')]);
  assert.deepEqual(activities.list(room)[0].detail.counts,[0,0]);
  activities.closeActivity(room,id);
  await ask('d','投票 #'+id+' 2');
  assert.deepEqual(activities.list(room)[0].detail.counts,[0,0]);
});

test('a transfer followed by the same sender’s question uses the bound forward only once',async t=>{
  const {ForwardSource}=await import('../../bin/shared/tool-services.js');
  const cfg=config();
  const room='ob11:1:group:2';
  const sent=[];
  let reads=0;
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    if(req.role==='interest')return gate(true,'直接请求',false,9);
    const data=JSON.parse(req.content);
    if (data.toolFeedback) {
      assert.deepEqual(data.toolFeedback.data.lines,['已确认周末出行']);
      assert.equal(req.tools,undefined);
      return {text:'{"text":"周末出行已确认"}'};
    }
    return tool('forward_read',{});
  }}});
  const host=new Harness(cfg,{models,output:{async send(reply){sent.push(reply);}}});
  t.after(()=>host.stop());
  const forward=new ForwardSource(room,'alice','fetch',async()=>{
    reads++;
    return {message:[{content:'已确认周末出行'}]};
  });
  host.receive({...input.triggers[0],id:'fetch',groupId:room,mentionedBot:true,
    text:'请总结',attachments:[{kind:'forward',id:'a'}]},undefined,undefined,undefined,forward);
  assert.equal(reads,0);
  await host.flush();
  assert.equal(reads,1);
  assert.deepEqual(sent.map(reply=>reply.sequence),[1,2]);
});

test('technical terms alone do not authorize web search after reading a screenshot',async t=>{
  const cfg=config(),queries=[],offered=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    if (req.role==='interest') return gate(true,'直接请求',false,9);
    if (!data.imageDetail) return tool('inspect_image',{source:1,images:[1]});
    if (!data.toolFeedback) {
      offered.push(req.tools?.map(s=>s.name)??[]);
      if (req.tools?.some(s=>s.name==='verify_public')) return tool('verify_public',{keywords:'Python SyntaxError'});
    }
    return {text:'{"text":"已解释"}'};
  }}});
  const host=new Harness(cfg,{models,inspect:async()=>({status:'observed',basis:'使用Python时出现SyntaxError'}),
    research:async(group,task)=>{queries.push(task.prompt);return {status:'found',sources:[]};},
    output:{async send(){}}});
  t.after(()=>host.stop());
  for (const [i,text] of ['请解释截图里的 MCP 是什么意思','Web 搜索是什么','请联网核实截图。不要搜索','请联网核实截图'].entries()) {
    host.receive({...input.triggers[0],id:String(i),text,mentionedBot:true,attachments:[{kind:'image',id:'photo'}]});
    await host.flush();
  }
  assert.equal(offered.length,4);
  for (const names of offered.slice(0,3)) {
    assert.ok(!names.includes('verify_public') && !names.includes('web_research'));
  }
  assert.deepEqual(queries,['Python SyntaxError']);
  const {default:provider}=await import('../../bin/plugin/providers/public-query/index.js');
  const extract=provider.capabilities.verify_public.run;
  assert.equal(extract('Python','使用Python时遇到错误'),'Python');
  assert.equal(extract('Python','Python.'),'Python');
  assert.equal(extract('Python','使用Python3或PythonExtension'),'');
});

test('closed activity history cannot hide active ballots and a malformed row cannot disable other rooms',async t=>{
  const {Activities}=await import('../../bin/harness/activities.js');
  const {openDatabase}=await import('../../bin/harness/sqlite.js');
  const dir=mkdtempSync(join(tmpdir(),'pot-activities-'));
  const file=join(dir,'db');
  const activities=new Activities(file,()=>{});
  t.after(()=>{activities.close();rmSync(dir,{recursive:true,force:true});});
  const room='ob11:88:group:22';
  const id=activities.create(room,{kind:'poll',title:'出行',options:['上午','下午']});
  const old=activities.create(room,{kind:'signup',title:'历史'});
  activities.closeActivity(room,old);
  for(let i=0;i<21;i++) {
    const key=activities.create(room,{kind:'signup',title:'活动'+i});
    activities.closeActivity(room,key);
  }
  assert.equal(activities.list(room)[0].id,id);
  assert.equal(activities.get(room,old).detail.closed,true);
  const page=activities.history(room);
  assert.equal(page.items.length,20);
  assert.deepEqual(activities.history(room,page.before).items.map(row=>row.id).at(-1),old);
  assert.deepEqual(activities.act(room,'a','1',{action:'join',id,choice:1}).detail.counts,[1,0]);
  const db=openDatabase(file);
  try{
    db.prepare('UPDATE activities SET spec=? WHERE id=?').run('invalid',activities.list(room)[1].id);
    assert.equal(activities.list(room)[0].id,id);
    assert.match(activities.warning(room),/无法读取/);
    assert.deepEqual(activities.list('other'),[]);
    assert.equal(activities.warning('other'),undefined);
    db.exec("CREATE TRIGGER fail_vote BEFORE INSERT ON votes BEGIN SELECT RAISE(ABORT,'write failed'); END");
    assert.throws(()=>activities.act(room,'b','2',{action:'join',id,choice:1}),/存储暂不可用/);
    db.exec('DROP TRIGGER fail_vote');
    assert.deepEqual(activities.get(room,id).detail.counts,[1,0]);
  } finally {db.close();}
});
