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
  assert.equal(permitted(rules,'a','draw',router.mainModelKey),false);
  assert.equal(permitted(rules,'a','web_research',router.mainModelKey),false);
});
