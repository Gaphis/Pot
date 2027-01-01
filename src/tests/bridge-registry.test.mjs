import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeRegistry } from '../../bin/bridge/registry.js';
import { JsonlBridge } from '../../bin/bridge/jsonl-bridge.js';
import pi from '../../bin/plugin/bridge/pi/index.js';
import { loadConfig } from '../../bin/harness/config.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { permitted, toolPolicy } from '../../bin/harness/tool-policy.js';

const config={...loadConfig(new URL('../../config/harness.json',import.meta.url)),connectionRetries:0};
const roleMap={enabled:['pi','second'],roles:{interest:'second',memory:'second'},options:{}};
const fixture=String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const name=process.argv.includes('--pi-settings')?'pi':'second';
const marker=new URL('events',import.meta.url);
for await(const line of createInterface({input:process.stdin})){
  const {id,method,params}=JSON.parse(line);
  const send=result=>console.log(JSON.stringify({id,result}));
  if(method==='hello'){send({protocolVersion:1});continue;}
  if(method==='selection'){
    if(process.argv.includes('broken')) {send({}); continue;}
    send({ready:true,model:'same',provider:'openai-codex',reasoning:'none',images:false,
      tools:!process.argv.includes('text-only'),sessionCache:true,search:false});
    continue;
  }
  if(method==='models'){send([{id:'same'}]);continue;}
  if(method!=='complete')continue;
  const text=params.messages.at(-1).content;
  appendFileSync(marker,JSON.stringify({name,pid:process.pid,role:params.role,session:params.sessionId,
    pi:!!process.env.OPENAI_API_KEY,other:!!process.env.OTHER_KEY,token:!!process.env.ONEBOT_ACCESS_TOKEN,
    tools:params.tools?.length})+'\n');
  if(text==='crash')process.exit(2);
  if(text==='deny'){console.log(JSON.stringify({id,error:{code:'AUTH_FAILED',message:'fixture'}}));continue;}
  if(text==='tool'){send({stopReason:'toolUse',toolCall:{name:'probe',arguments:{value:name}}});continue;}
  const answer={text:JSON.stringify({text:name}),stopReason:'stop',usage:{input:2,output:1}};
  if(text==='slow')setTimeout(()=>send(answer),350);
  else send(answer);
}
`;

async function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'pot-bridges-'));
  const script=join(dir,'synthetic.mjs'),path=join(dir,'bridges.local.json');
  writeFileSync(script,fixture);
  writeFileSync(path,JSON.stringify(roleMap));
  const second={
    id:'second',label:'Offline CLI',environment:['OTHER_KEY'],fields:[{key:'mode',label:'Mode'}],
    create:({environment,options})=>new JsonlBridge({
      command:process.execPath,args:[script,options.mode??'normal'],env:environment,
    }),
  };
  const registry=new BridgeRegistry([pi,second],path,undefined,{
    PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,POT_PI_BRIDGE:script,
    OPENAI_API_KEY:'test',OTHER_KEY:'test',ONEBOT_ACCESS_TOKEN:'test',
  });
  t.after(async()=>{await registry.close();await rm(dir,{recursive:true,force:true});});
  await registry.start();
  const router=new ModelRouter(config,'deepseek',{});
  registry.onChange=routes=>router.bindBridges(routes);
  router.bindBridges(registry.routes());
  const session=randomUUID();
  const run=(role,content='ok',tools)=>router.engine.run(config.profiles.deepseek.main,
    {role,content,tools,cacheSessionId:session,signal:AbortSignal.timeout(3000),timeoutMs:2000,system:'test'},r=>r);
  const events=()=>readFileSync(join(dir,'events'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const change=body=>registry.change({revision:registry.snapshot().revision,...body});
  return {router,registry,run,events,path,change};
}

test('two JSONL implementations use one Core API with separate credentials, sessions and cooldowns',async t=>{
  const {router,run,events,change}=await setup(t);
  assert.equal(router.ready,true);
  assert.equal(router.mainModelKey,'pi/openai-codex/same');
  assert.equal(router.agentModels.compact.bridge,'second');
  assert.equal(router.agentModels.mainCompact.bridge,'pi');
  const spec=[{name:'probe',description:'test',parameters:{type:'object'}}];
  for(const [role,name] of [['main','pi'],['interest','second']]){
    const answer=await run(role,'tool',spec);
    assert.equal(answer.toolCall.arguments.value,name);
    assert.equal((await run(role)).usage.output,1);
  }
  const [a,b,c,d]=events();
  assert.equal(a.session,b.session);
  assert.equal(c.session,d.session);
  assert.notEqual(a.session,c.session);
  assert.deepEqual([a.pi,a.other,a.token,c.pi,c.other,c.token],[true,false,false,false,true,false]);
  await assert.rejects(run('memory','deny'),{code:'AUTH_FAILED'});
  assert.equal(router.roleReady('interest'),false);
  assert.equal(router.roleReady('main'),true);
  assert.equal(router.pauses[0].bridge,'second');
  const inflight=run('main','slow');
  await change({restart:'second'});
  assert.equal((await inflight).text,'{"text":"pi"}');
  assert.equal(router.ready,true);
  await run('main');
  await run('interest');
  assert.equal(events().at(-2).pid,a.pid);
  assert.notEqual(events().at(-1).pid,c.pid);
  assert.equal(events().at(-1).session,c.session);
});

test('a crashed CLI recovers without retiring or replaying work on the other bridge',async t=>{
  const {router,run,events}=await setup(t);
  await run('main');
  const before=events()[0];
  const pending=run('main','slow');
  await assert.rejects(run('interest','crash'),{code:'BRIDGE_EXIT'});
  assert.equal(router.roleReady('interest'),false);
  assert.equal(router.roleReady('main'),true);
  assert.equal((await pending).text,'{"text":"pi"}');
  for(let n=0;n<120 && !router.ready;n++)await sleep(30);
  assert.equal(router.ready,true);
  await run('main');
  await run('interest');
  assert.equal(events().at(-2).pid,before.pid);
  const calls=events().filter(row=>row.name==='second');
  assert.equal(calls.length,2);
  assert.notEqual(calls[0].pid,calls[1].pid);
});

test('bridge edits reject unknown plugins and roll back failed handshakes, then persist a role switch',async t=>{
  const {router,run,events,registry,path,change}=await setup(t);
  await run('main');
  const first=events()[0];
  for (const settings of [
    {...roleMap,enabled:['unknown']},
    {...roleMap,options:{second:{command:'other'}}},
    {...roleMap,options:{second:{mode:'broken'}}},
  ]) await assert.rejects(change({settings}));
  assert.deepEqual(JSON.parse(readFileSync(path)),roleMap);
  await run('main');
  assert.equal(events().at(-1).pid,first.pid);
  const settings={...roleMap,roles:{main:'second'},options:{second:{mode:'text-only'}}};
  await change({settings});
  assert.equal(router.roleReady('task'),false);
  assert.equal(router.mainModelKey,'second/openai-codex/same');
  assert.notEqual((await run('main')).text,'{"text":"pi"}');
  assert.notEqual(events().at(-1).session,first.session);
  assert.equal(events().at(-1).name,'second');
  assert.deepEqual(JSON.parse(readFileSync(path)),settings);
  await assert.rejects(registry.change({revision:0,restart:'pi'}));
  const rules=toolPolicy.parse({byModel:{'openai-codex/same':{deny:['draw']},[router.mainModelKey]:{deny:['web_research']}}});
  assert.equal(permitted(rules,'a','draw',router.mainTarget),false);
  assert.equal(permitted(rules,'a','web_research',router.mainModelKey),false);
  assert.equal(permitted(rules,'a','web_research',router.mainTarget),false);
});

const demoTarget=model=>({provider:'fixture',model,ready:true,images:false,search:false,reasoning:'none'});
function temporaryRegistry(t){
  const dir=mkdtempSync(join(tmpdir(),'pot-registry-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'bridges.local.json');
  const base={id:'pi',label:'Local',create:()=>({
    ready:true,selection:async()=>demoTarget('base'),async close(){},async complete(){return {text:'ok'};},
  })};
  const make=(plugins=[],env={})=>new BridgeRegistry([base,...plugins],file,undefined,env,false);
  const apply=(registry,body)=>registry.change({revision:registry.snapshot().revision,...body});
  return {dir,file,make,apply,base};
}

test('Pi receives SDK environment authentication while an unrelated CLI does not',async t=>{
  const {dir,file}=temporaryRegistry(t);
  const {PiProvider}=await import('../../bin/harness/pi-provider.js');
  const provider='groq',model='openai/gpt-oss-120b';
  writeFileSync(join(dir,'settings.json'),JSON.stringify({defaultProvider:provider,defaultModel:model}));
  const environment={PI_OFFLINE:'1',PI_CODING_AGENT_DIR:dir,HOME:dir,USERPROFILE:dir,
    PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GROQ_API_KEY:'offline-placeholder'};
  const direct=new PiProvider('pi',undefined,false,'inherit',environment);
  t.after(()=>direct.close());
  const expected=await direct.selection();
  assert.equal(expected.ready,true);
  writeFileSync(file,JSON.stringify({enabled:['pi','second']}));
  let received;
  const other={id:'second',label:'Other',create(ctx){
    received=ctx.environment;
    return {ready:true,async selection(){return demoTarget('other');},async close(){}};
  }};
  const registry=new BridgeRegistry([pi,other],file,undefined,environment);
  t.after(()=>registry.close());
  await registry.start();
  const actual=registry.routes().main.selection;
  assert.deepEqual([actual.provider,actual.model,actual.ready],[provider,model,true]);
  assert.equal(received.GROQ_API_KEY,undefined);
  assert.doesNotMatch(JSON.stringify(registry.snapshot()),/offline-placeholder/);
});

test('disabled options survive an uninstall without blocking boot or allowing unknown writes',async t=>{
  const {file,make,apply,base}=temporaryRegistry(t);
  const registry=make([{...base,id:'old',fields:[{key:'model',label:'Model'}]}]);
  await registry.start();
  const options={old:{model:'retained-choice'}};
  await apply(registry,{settings:{enabled:['pi','old'],options}});
  await apply(registry,{settings:{enabled:['pi'],options}});
  await registry.close();
  const upgraded=make();
  t.after(()=>upgraded.close());
  await upgraded.start();
  assert.equal(upgraded.routes().main.selection.ready,true);
  const state=upgraded.snapshot();
  assert.deepEqual(state.retainedOptions,['old']);
  assert.doesNotMatch(JSON.stringify(state),/retained-choice/);
  await assert.rejects(apply(upgraded,{settings:{enabled:['pi'],options}}));
  await apply(upgraded,{settings:{...state.settings,roles:{main:'pi'}}});
  assert.deepEqual(JSON.parse(readFileSync(file)).options,options);
  await apply(upgraded,{removeOptions:'old'});
  assert.deepEqual(JSON.parse(readFileSync(file)).options,{});
  assert.deepEqual(upgraded.snapshot().retainedOptions,[]);
  await assert.rejects(apply(upgraded,{removeOptions:'pi'}));
});

test('an old draft cannot overwrite assignments after a worker restart',async t=>{
  const {make,apply,file,base}=temporaryRegistry(t);
  const installed=[{...base,id:'second'}];
  const old=make(installed);
  await old.start();
  const stale=old.snapshot().revision;
  await apply(old,{settings:{...roleMap,roles:{memory:'second'}}});
  await old.close();
  const next=make(installed);
  t.after(()=>next.close());
  await next.start();
  await assert.rejects(next.change({revision:stale,settings:{...roleMap,roles:{interest:'second'}}}));
  assert.deepEqual(JSON.parse(readFileSync(file)).roles,{memory:'second'});
});

test('a candidate handshake refresh while another bridge starts cannot publish an obsolete model',async t=>{
  const {make,apply,base}=temporaryRegistry(t);
  const slow=Promise.withResolvers(),started=Promise.withResolvers();
  let fast;
  const registry=make([
    {...base,id:'fast',create:()=>fast={...base.create(),selection:async()=>demoTarget('first'),
      async complete(_,target){assert.equal(target.model,'second');return {text:target.model};}}},
    {...base,id:'slow',create:()=>({...base.create(),selection(){started.resolve();return slow.promise;}})},
  ]);
  t.after(()=>registry.close());
  await registry.start();
  const saving=apply(registry,{settings:{enabled:['pi','fast','slow'],roles:{main:'fast'}}});
  await started.promise;
  await new Promise(resolve=>setImmediate(resolve));
  fast.onHealth?.(true,demoTarget('second'));
  slow.resolve(demoTarget('other'));
  await saving;
  const models=new ModelRouter(config,'deepseek',{});
  models.bindBridges(registry.routes());
  assert.equal(models.agentModels.main.model,'second');
  assert.equal(await models.engine.run(config.profiles.deepseek.main,
    {role:'main',system:'',content:'test',signal:AbortSignal.timeout(1000),timeoutMs:500},r=>r.text),'second');
});

test('registry close waits for unpublished candidates during both startup and edits',async t=>{
  for(const starting of [false,true]){
    const {file,make,base,apply}=temporaryRegistry(t);
    const started=Promise.withResolvers(),closing=Promise.withResolvers(),release=Promise.withResolvers();
    const settings={enabled:['pi','pending']};
    if (starting) writeFileSync(file,JSON.stringify(settings));
    const registry=make([{...base,id:'pending',create:()=>({...base.create(),
      selection(){started.resolve();return new Promise(()=>{});},
      async close(){closing.resolve();await release.promise;},
    })}]);
    if(!starting) await registry.start();
    const done=starting ? registry.start() : assert.rejects(apply(registry,{settings}));
    await started.promise;
    let closed=false;
    const stop=registry.close().then(()=>{closed=true;});
    await closing.promise;
    await new Promise(resolve=>setImmediate(resolve));
    try { assert.equal(closed,false); }
    finally {release.resolve();await Promise.all([stop,done]);}
    assert.ok(closed);
  }
});

test('retired fields stay isolated after a disabled plugin upgrade, with current fields intact',async t=>{
  const {file,base,make,apply}=temporaryRegistry(t);
  const first=make([{...base,id:'aux',fields:[{key:'model'},{key:'retired'}]}]);
  await first.start();
  const options={aux:{model:'A',retired:'old-value'}};
  for (const enabled of [['pi','aux'],['pi']]) await apply(first,{settings:{enabled,options}});
  await first.close();
  const next=make([{...base,id:'aux',fields:[{key:'model'},{key:'replacement'}]}]);
  t.after(()=>next.close());
  await next.start();
  const state=next.snapshot();
  assert.deepEqual(state.retainedOptions,['aux']);
  assert.equal(next.routes().main.selection.ready,true);
  assert.doesNotMatch(JSON.stringify(state),/old-value/);
  assert.deepEqual(state.settings.options,{aux:{model:'A'}});
  await assert.rejects(apply(next,{settings:{enabled:['pi'],options}}));
  await apply(next,{settings:{enabled:['pi','aux'],options:{aux:{model:'B'}}}});
  assert.deepEqual(JSON.parse(readFileSync(file)).options,{aux:{model:'B',retired:'old-value'}});
  await apply(next,{removeOptions:'aux'});
  assert.deepEqual(JSON.parse(readFileSync(file)).options,{aux:{model:'B'}});
});

test('edits and targeted cleanup never overwrite external edits, including a new file',async t=>{
  const {file,make,apply}=temporaryRegistry(t);
  const first=make();
  await first.start();
  writeFileSync(file,JSON.stringify({enabled:['pi'],options:{retired:{x:'keep'}}}));
  await assert.rejects(apply(first,{settings:first.snapshot().settings}),/磁盘/);
  await first.close();
  const next=make();
  t.after(()=>next.close());
  await next.start();
  const handEdited=JSON.stringify({enabled:['pi'],roles:{memory:'pi'},options:{retired:{x:'keep'}}});
  writeFileSync(file,handEdited);
  await assert.rejects(apply(next,{removeOptions:'retired'}),/磁盘/);
  await assert.rejects(apply(next,{settings:next.snapshot().settings}),/磁盘/);
  assert.equal(readFileSync(file,'utf8'),handEdited);
});

test('an auxiliary outage preserves drafts and cannot mask missing main or unsupported roles',async t=>{
  const {make,base,apply}=temporaryRegistry(t);
  const registry=make([{...base,id:'aux'}]);
  t.after(()=>registry.close());
  await registry.start();
  await apply(registry,{settings:{enabled:['pi','aux'],roles:{memory:'aux'}}});
  const models=new ModelRouter(config,'deepseek',{});
  registry.onChange=routes=>models.bindBridges(routes);
  const main=registry.connection('pi'),other=registry.connection('aux');
  main.onHealth(true,{...demoTarget('text'),tools:false});
  for (const role of ['vision','detail','task']) {
    assert.equal(models.agentModels[role].ready,false);
    assert.equal(models.roleReady(role),false);
  }
  assert.equal(models.agentModels.task.reason,'tools');
  assert.equal(models.agentModels.main.ready,true);
  main.onHealth(true,{...demoTarget('missing'),ready:false});
  const draft=registry.snapshot();
  other.onHealth(false);
  assert.equal(registry.snapshot().revision,draft.revision);
  assert.notEqual(registry.snapshot().healthRevision,draft.healthRevision);
  assert.equal(models.agentModels.memory.reason,'recovering');
  assert.equal(models.ready,false);
  assert.equal(models.recovering,false);
  await registry.change({revision:draft.revision,settings:{...draft.settings,roles:{memory:'aux',main:'pi'}}});
});

test('Pi user-declared key names enable custom offline selection only for Pi',async t=>{
  const {dir,file,base}=temporaryRegistry(t);
  const {piEnvironmentKeys}=await import('../../bin/plugin/bridge/pi/environment.js');
  const keyFile=join(dir,'pi-environment.local.json');
  writeFileSync(keyFile,JSON.stringify({names:['POT_DEMO_LOCAL_KEY']}));
  writeFileSync(join(dir,'settings.json'),JSON.stringify({defaultProvider:'local-demo',defaultModel:'demo'}));
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{'local-demo':{
    baseUrl:'http://127.0.0.1:1/v1',api:'openai-completions',apiKey:'$POT_DEMO_LOCAL_KEY',models:[{id:'demo',name:'Demo'}],
  }}}));
  writeFileSync(file,JSON.stringify({enabled:['pi','second']}));
  const environment={PI_OFFLINE:'1',PI_CODING_AGENT_DIR:dir,HOME:dir,USERPROFILE:dir,
    PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,POT_DEMO_LOCAL_KEY:'test-only-value'};
  let received;
  const other={...base,id:'second',create(ctx){received=ctx.environment;return base.create();}};
  const registry=new BridgeRegistry([{...pi,environment:piEnvironmentKeys(keyFile)},other],file,undefined,environment);
  t.after(()=>registry.close());
  await registry.start();
  const target=registry.routes().main.selection;
  assert.deepEqual([target.provider,target.model,target.ready],['local-demo','demo',true]);
  assert.equal(received.POT_DEMO_LOCAL_KEY,undefined);
  assert.doesNotMatch(JSON.stringify(registry.snapshot()),/POT_DEMO_LOCAL_KEY|test-only-value/);
});

test('bridge handshakes use the configured timeout for each new connection',async t=>{
  const {file,base,apply}=temporaryRegistry(t);
  const times=[];
  const plugin={...base,create:()=>({...base.create(),async selection(timeout){
    times.push(timeout);
    return demoTarget('base');
  }})};
  let timeout=60000;
  const registry=new BridgeRegistry([plugin],file,undefined,{},false,()=>timeout);
  t.after(()=>registry.close());
  await registry.start();
  timeout=3500;
  await apply(registry,{restart:'pi'});
  assert.deepEqual(times,[60000,3500]);
});

test('initial timeout recovers automatically without retrying malformed selections or reviving a disabled bridge',async t=>{
  const {file,base,apply}=temporaryRegistry(t);
  writeFileSync(file,JSON.stringify({enabled:['pi','broken','removed']}));
  t.mock.timers.enable({apis:['setTimeout']});
  const tries={},closed=[];
  const plugins=['pi','broken','removed'].map(id=>({...base,id,create:()=>({
    ready:true,async selection(){
      tries[id]=(tries[id]??0)+1;
      if(id==='broken')return {};
      if(tries[id]<3)throw new DOMException('fixture','TimeoutError');
      return demoTarget(id);
    },async close(){closed.push(id);},
  })}));
  const registry=new BridgeRegistry(plugins,file);
  t.after(()=>registry.close());
  await registry.start();
  const state=registry.snapshot();
  assert.equal(registry.routes().main.recovering,true);
  assert.deepEqual(state.plugins.map(p=>p.failure),['TIMEOUT','INVALID_SELECTION','TIMEOUT']);
  assert.equal(closed.length,3);
  await apply(registry,{settings:{enabled:['pi','broken']}});
  const revision=registry.snapshot().revision;
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(1000);await turn();
  assert.equal(tries.pi,2);
  t.mock.timers.tick(1999);await turn();
  assert.equal(tries.pi,2);
  t.mock.timers.tick(1);await turn();
  assert.deepEqual(tries,{pi:3,broken:1,removed:1});
  assert.equal(registry.routes().main.selection.ready,true);
  assert.equal(registry.snapshot().revision,revision);
  assert.equal(registry.snapshot().plugins[0].failure,undefined);
});

test('repairing a current field preserves retired values on the same bridge until explicit removal',async t=>{
  const {file,make,apply}=temporaryRegistry(t);
  const plugin={id:'fixture',label:'Fixture',fields:[{key:'mode',label:'Mode'}],create({options}){
    assert.deepEqual(options,{mode:options.mode});
    return {ready:true,selection:async()=>demoTarget('fixture'),async close(){}};
  }};
  for (const mode of ['ok',3]) {
    const settings={enabled:['fixture'],options:{fixture:{mode,legacy:'preserve'}}};
    writeFileSync(file,JSON.stringify(settings));
    const reg=make([plugin]);
    t.after(()=>reg.close());
    await reg.start();
    assert.equal(reg.routes().main.selection.ready,mode==='ok');
    assert.deepEqual(reg.snapshot().retainedOptions,['fixture']);
    assert.doesNotMatch(JSON.stringify(reg.snapshot()),/preserve/);
    await apply(reg,{settings:{enabled:['fixture'],options:{fixture:{mode:'fixed'}}}});
    assert.equal(reg.routes().main.selection.ready,true);
    assert.deepEqual(JSON.parse(readFileSync(file)).options.fixture,{mode:'fixed',legacy:'preserve'});
    await reg.close();
    const reopened=make([plugin]);
    t.after(()=>reopened.close());
    await reopened.start();
    assert.equal(reopened.routes().main.selection.ready,true);
    assert.deepEqual(reopened.snapshot().retainedOptions,['fixture']);
    assert.deepEqual(reopened.snapshot().settings.options.fixture,{mode:'fixed'});
    await apply(reopened,{removeOptions:'fixture'});
    assert.deepEqual(JSON.parse(readFileSync(file)).options.fixture,{mode:'fixed'});
    await reopened.close();
  }
});

test('corrupt bridge options stay local and only disable the affected bridge until repaired',async t=>{
  const {file,make,apply}=temporaryRegistry(t);
  const options={retired:{model:3,secret:'private-value'},second:{mode:42}};
  writeFileSync(file,JSON.stringify({...roleMap,options}));
  const starts=[];
  const second={id:'second',label:'Second',fields:[{key:'mode',label:'Mode'}],create(ctx){
    starts.push(ctx.options.mode);
    return {ready:true,selection:async()=>demoTarget('second'),async close(){}};
  }};
  const registry=make([second]);
  t.after(()=>registry.close());
  await registry.start();
  assert.equal(registry.routes().main.selection.ready,true);
  assert.equal(registry.routes().interest.selection.ready,false);
  assert.deepEqual(starts,[]);
  const view=registry.snapshot();
  assert.doesNotMatch(JSON.stringify(view),/private-value/);
  assert.deepEqual(view.plugins.filter(p=>p.failure==='INVALID_OPTIONS').map(p=>p.id),['second','retired']);
  await assert.rejects(apply(registry,{restart:'second'}));
  await assert.rejects(apply(registry,{settings:{...roleMap,options:{second:{mode:42}}}}));
  await apply(registry,{settings:{...roleMap,options:{second:{mode:'fixed'}}}});
  assert.deepEqual(starts,['fixed']);
  assert.equal(registry.routes().interest.selection.ready,true);
  assert.deepEqual(JSON.parse(readFileSync(file)).options,{retired:options.retired,second:{mode:'fixed'}});
  await apply(registry,{removeOptions:'retired'});
  assert.deepEqual(registry.snapshot().retainedOptions,[]);
});

test('a missing enabled plugin isolates its assigned roles and remains removable in the console',async t=>{
  const {file,make,apply}=temporaryRegistry(t);
  writeFileSync(file,JSON.stringify({...roleMap,options:{second:{model:'old-private-value'}}}));
  const registry=make();
  t.after(()=>registry.close());
  await registry.start();
  assert.equal(registry.routes().main.selection.ready,true);
  assert.equal(registry.routes().interest.selection.ready,false);
  assert.equal(registry.routes().interest.id,'second');
  const view=registry.snapshot();
  assert.equal(view.plugins.find(p=>p.id==='second').failure,'MISSING_PLUGIN');
  assert.doesNotMatch(JSON.stringify(view),/old-private-value/);
  await assert.rejects(apply(registry,{settings:roleMap}));
  await apply(registry,{settings:{enabled:['pi']}});
  assert.equal(registry.routes().interest.id,'pi');
  assert.equal(JSON.parse(readFileSync(file)).options.second.model,'old-private-value');
});
