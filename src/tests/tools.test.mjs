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
import { ModelRouter } from '../../bin/harness/models.js';
import { fixture } from './voice-fixture.mjs';
import { tool } from './tool-fixtures.mjs';
import { gate } from './role-fixtures.mjs';

const config=()=>loadConfig(new URL('../../config/harness.json',import.meta.url));
const groupId='qq:123:group:demo';
const input={kind:'direct',triggers:[{id:'a',groupId,userId:'alice',text:'hello',attachments:[],timestamp:Date.now()}]};
const controller=()=>({groupId,allowed:()=>true,signal:AbortSignal.timeout(2000),actions:{},triggers:input.triggers});
const spec={name:'demo',description:'demonstration',parameters:{type:'object',properties:{}}};
const definition={name:'demo',description:spec.description,schema:z.strictObject({value:z.string().max(12)})};
const call={name:'demo',arguments:{value:'hello'}};

test('the generic JSONL contract rejects legacy flags, duplicate, excessive and invalid definitions',()=>{
  const params={provider:'deepseek',model:'demo',role:'main',messages:[{role:'user',content:'demo'}]};
  const parse=extra=>requestSchema.safeParse({id:'x',method:'complete',params:{...params,...extra}}).success;
  assert.ok(parse({tools:[spec]}));
  for (const bad of [{voiceTool:true},{scheduleTools:'initial'},{tools:[spec,spec]},
    {tools:Array.from({length:17},(_,i)=>({...spec,name:'x'+i}))},
    {tools:[{...spec,parameters:{type:'string'}}]},{tools:[{...spec,name:'bad name'}]}]) assert.equal(parse(bad),false);
});

test('one registered schema survives a supplier change, validates scoped calls and rejects old, cancelled or duplicate dispatch',async()=>{
  const executions=[];
  const backends=new Providers();
  for (const name of ['first','next']) backends.register(name,()=>async(args,ctx)=>{
    executions.push([name,args.value,ctx.groupId]);
    return {kind:'deliver',segments:[{type:'text',text:name}]};
  });
  const registry=new ToolRegistry().register({...definition,execute:backends});
  const policy=toolPolicy.parse({providers:{demo:'first'}});
  const resolve=()=>registry.resolve(input,policy,'model');
  const first=resolve();
  assert.throws(()=>first.bind({...call,arguments:{value:'bad',groupId:'another'}}),{code:'INVALID_MAIN_SCHEMA'});
  const once=first.bind(call);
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

test('the host keeps gate-only tools private and strips disabled tools, hints and metadata',async()=>{
  const cfg=config(),tools=createMainTools();
  cfg.tools.disabled=['reply_voice','schedule_create','schedule_list','web_research','draw'];
  const offered=tools.resolve({...input,voiceEnabled:true,scheduleEnabled:true,researchEnabled:true},cfg.tools,'model');
  assert.equal(offered.specs,undefined);
  assert.deepEqual(offered.hints,[]);
  assert.throws(()=>offered.bind({name:'inspect_image',arguments:{}}),{code:'INVALID_MAIN_SCHEMA'});
  const internal=tools.resolve(input,cfg.tools,'model',true);
  assert.ok(internal.has('inspect_image') && internal.has('recall_memory'));
  assert.throws(()=>internal.bind({name:'recall_memory',arguments:{userId:'other'}}));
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
      return res.end(JSON.stringify({results:[{title:'bad',url:'http://127.0.0.1/test'},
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
  writeFileSync(join(root,'voice.local.json'),JSON.stringify({enabled:true,port,model:'demo-tts',voice:'demo'}));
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
