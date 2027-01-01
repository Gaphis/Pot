import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { PiProvider } from '../../bin/harness/pi-provider.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { loadConfig } from '../../bin/harness/config.js';
import { offlineCodex } from './codex-fixture.mjs';

const config = loadConfig(new URL('../../config/harness.json',import.meta.url));
const target = config.profiles.deepseek.main;
const request = (content, timeoutMs=1000) => ({
  content, timeoutMs, signal: new AbortController().signal, role:'main', system:'fixture',
});

// Real child process, synthetic JSONL protocol. No provider, network, or QQ traffic.
function fixture(t, native=false) {
  const dir=mkdtempSync(join(tmpdir(),'pot-pi-restart-'));
  const entry=join(dir,'test-bridge.mjs');
  writeFileSync(join(dir,'events'),'');
  writeFileSync(entry,[
    "import {createInterface} from 'node:readline';",
    "import {appendFileSync,existsSync} from 'node:fs';",
    "const note = x => appendFileSync(new URL('events',import.meta.url),x+'\\n');",
    "note('boot');",
    "for await(const line of createInterface({input:process.stdin})){",
    "  const {id,method,params}=JSON.parse(line);",
    "  note(method);",
    "  const send=result=>console.log(JSON.stringify({id,result}));",
    "  const upgraded=existsSync(new URL('upgraded',import.meta.url));",
    "  if(method==='hello'){send({protocolVersion:1,...(upgraded && {capabilities:['previewEdge','region','connectionTimeoutMs']})});continue;}",
    "  if(params?.connectionTimeoutMs!==undefined)note('timeout:'+params.connectionTimeoutMs);",
    "  if(!upgraded && params && ('previewEdge' in params || 'region' in params)){console.log(JSON.stringify({id,error:{code:'INVALID_REQUEST',message:'legacy'}}));continue;}",
    "  if(params?.imageSha256)note(params.region?'crop':params.previewEdge!==undefined?'preview':'original');",
    "  if(method==='selection'){send({provider:'deepseek',model:'fixture',ready:true,images:false,search:false,reasoning:'none'});continue;}",
    "  if(method==='cancel'){send({accepted:true});continue;}",
    "  const text=params.messages[0].content;",
    "  const marker=new URL('new-worker-ready',import.meta.url);",
    "  if(text==='fresh-during-drain')appendFileSync(marker,'ready');",
    "  if(text==='slow'){const wait=setInterval(()=>{if(existsSync(marker)){clearInterval(wait);send({text:'completed',stopReason:'stop'});}},10);wait.unref();continue;}",
    "  if(text==='anonymous'){console.log(JSON.stringify({id:null,error:{code:'TOO_LARGE',message:'limit'}}));continue;}",
    "  if(text==='oversize-output'){process.stdout.write('{\\\"id\\\":'+JSON.stringify(id)+',\\\"result\\\":{\\\"text\\\":\\\"'+'界'.repeat(1500000)+'\\\"}}\\r\\n');continue;}",

    "  if(text==='crash')process.exit(3);",
    "  if(text==='stall')continue;",
    "  if(text==='noise'){console.log('sdk diagnostic');console.log(JSON.stringify({id:'older',result:{text:'stale'}}));}",
    "  send({text:process.env.DEEPSEEK_API_KEY==='test-local'?'ok':'missing',stopReason:'stop'});",
    "}",
  ].join('\n'));
  const saved={POT_PI_BRIDGE:process.env.POT_PI_BRIDGE,DEEPSEEK_API_KEY:process.env.DEEPSEEK_API_KEY};
  process.env.POT_PI_BRIDGE=entry;
  process.env.DEEPSEEK_API_KEY='test-local';
  let pi;
  try {
    pi=new PiProvider(native?'pi':{deepseek:true,openai:false});
  } finally {
    for (const [key,value] of Object.entries(saved)) {
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
  const changes=[];
  pi.onHealth=(ready,selection)=>changes.push([ready,selection?.model]);
  t.after(async()=>{await pi.close();rmSync(dir,{recursive:true,force:true});});
  const router=new ModelRouter(config,'deepseek',{deepseek:pi});
  return {pi,router,changes,upgrade:()=>writeFileSync(join(dir,'upgraded'),''),events:()=>readFileSync(join(dir,'events'),'utf8').trim().split('\n')};
}

async function until(predicate) {
  for(let i=0;i<200;i++) {
    if(predicate())return;
    await sleep(25);
  }
  assert.fail('bridge state did not change');
}

test('Pi skips stdout noise and stale IDs, restores a crashed child, never replays paid work', async t=>{
  const {pi,router,changes,events}=fixture(t);
  assert.equal((await pi.complete(request('noise'),target)).text,'ok');
  await assert.rejects(pi.complete(request('crash'),target),{code:'BRIDGE_EXIT'});
  await until(()=>!router.ready);
  assert.equal(router.roleReady('main'),false);
  await assert.rejects(pi.complete(request('during outage'),target),{code:'BRIDGE_EXIT'});
  await until(()=>router.ready);
  assert.equal((await pi.complete(request('fresh'),target)).text,'ok');
  assert.deepEqual(changes.map(x=>x[0]),[false,true]);
  assert.deepEqual(events(),['boot','complete','complete','boot','hello','complete']);
});

test('external Pi workers receive the connection timeout only when advertised',async t=>{
  for(const upgraded of [false,true]){
    const {pi,events,upgrade}=fixture(t);
    if (upgraded) upgrade();
    const ask=connectionTimeoutMs=>pi.complete({...request('ok'),connectionTimeoutMs},target);
    await ask(600);await ask(700);
    assert.equal(events().filter(e=>e==='hello').length,1);
    assert.deepEqual(events().filter(e=>e.startsWith('timeout:')),upgraded?['timeout:600','timeout:700']:[]);
  }
});

test('native Pi rechecks selection after idle death, intentional close cancels pending restart',async t=>{
  const {pi,changes,events}=fixture(t,true);
  await pi.selection();
  pi.worker.child.kill('SIGKILL');
  await until(()=>changes.length===2);
  assert.deepEqual(changes,[[false,undefined],[true,'fixture']]);
  assert.deepEqual(events(),['boot','selection','boot','selection']);
  pi.worker.child.kill('SIGKILL');
  await until(()=>!pi.ready);
  await pi.close();
  await sleep(2200);
  assert.equal(events().filter(x=>x==='boot').length,2);
});

test('watchdog rotates a stalled worker and new work waits for its replacement handshake',async t=>{
  const {pi,router,events}=fixture(t);
  await assert.rejects(pi.complete(request('stall',5),target),{code:'TIMEOUT'});
  assert.equal(router.ready,true);
  assert.equal((await pi.complete(request('after watchdog'),target)).text,'ok');
  assert.deepEqual(events().filter(e=>e!=='cancel'),['boot','complete','boot','hello','complete']);
});

test('a stalled ID cannot terminate a concurrent completion or replay its work',{timeout:11000},async t=>{
  const {pi,events}=fixture(t);
  const stuck=assert.rejects(pi.complete(request('stall',5),target),{code:'TIMEOUT'});
  const slow=pi.complete(request('slow',7000),target);
  await stuck;
  assert.equal(pi.ready,true);
  assert.equal((await pi.complete(request('fresh-during-drain'),target)).text,'ok');
  assert.equal((await slow).text,'completed');
  assert.equal(events().filter(x=>x==='hello').length,1);
  assert.equal(events().filter(x=>x==='complete').length,3);
  assert.ok(events().includes('cancel'));
});

test('oversize checks include JSON escaping and anonymous size failures return promptly',{timeout:2500},async t=>{
  const {pi,events}=fixture(t);
  await assert.rejects(pi.complete(request('"'.repeat(2100000)),target),{code:'TOO_LARGE'});
  await assert.rejects(pi.complete(request('anonymous'),target),{code:'TOO_LARGE'});
  assert.equal((await pi.complete(request('fresh'),target)).text,'ok');
  assert.deepEqual(events(),['boot','complete','complete']);
});

test('an oversized child frame fails only its matching request and preserves concurrent and following frames',
  {timeout:5000},async t=>{
  const {pi}=fixture(t);
  const oversized=assert.rejects(pi.complete(request('oversize-output',4000),target),{code:'TOO_LARGE'});
  const peer=pi.complete(request('fresh',4000),target);
  await oversized;
  assert.equal((await peer).text,'ok');
  assert.equal((await pi.complete(request('after',4000),target)).text,'ok');
  assert.equal(pi.ready,true);
});

test('aborting a hung call frees the group promptly without interrupting its concurrent peer',
  {timeout:5000}, async t=>{
  const {pi,events}=fixture(t);
  const signal=new AbortController();
  const cancelled=assert.rejects(pi.complete({...request('stall',30000),signal:signal.signal},target),
    {code:'CANCELLED'});
  const peer=pi.complete(request('slow',30000),target);
  await until(()=>events().filter(x=>x==='complete').length===2);
  signal.abort();
  await cancelled;
  assert.equal((await pi.complete(request('fresh-during-drain'),target)).text,'ok');
  assert.equal((await peer).text,'completed');
  assert.equal(events().filter(x=>x==='cancel').length,1);
  assert.equal(events().filter(x=>x==='complete').length,3);
});


test('a stalled Codex transport in the actual Pi bridge rotates while an accepted peer drains',
  {timeout:20000},async t=>{
  const {provider,selection,requests}=await offlineCodex(t);
  const model={provider:selection.provider,model:selection.model,maxTokens:512};
  const worker=provider.worker;
  const stop=new AbortController();
  const hanging=assert.rejects(provider.complete({...request('stall',10000),signal:stop.signal},model),{code:'CANCELLED'});
  const peer=provider.complete(request('peer',10000),model);
  for(let i=0;i<300 && requests().length<2;i++)await sleep(10);
  assert.equal(requests().length,2);
  stop.abort();
  await hanging;
  assert.notEqual(provider.worker,worker);
  assert.ok(worker.draining);
  const next=provider.complete(request('next',10000),model);
  const replies=await Promise.all([peer,next]);
  assert.deepEqual(replies.map(r=>JSON.parse(r.text).text),['ok','ok']);
  assert.deepEqual(requests().flatMap(r=>r.messages).sort(),['next','peer','stall']);
  await worker.closed;
  assert.equal(provider.workers.size,1);
  const current=provider.worker;
  await provider.close();
  assert.equal(current.child.exitCode,0);
});

test('vision feature negotiation is shared per worker and never silently drops a crop',async t=>{
  const {pi,router,events,upgrade}=fixture(t);
  const picture={...request('vision',5000),role:'vision',imagePlugin:'pi-vision',imageSha256:'b'.repeat(64)};
  const preview={...picture,previewEdge:1024};
  const detail={...picture,role:'detail',region:{x:0,y:0,width:0.5,height:1}};
  const replies=await Promise.all([pi.complete(preview,target),pi.complete({...preview,previewEdge:0},target)]);
  assert.deepEqual(replies.map(r=>r.text),['ok','ok']);
  await assert.rejects(pi.complete(detail,target),{code:'IMAGE_REGION_UNSUPPORTED'});
  assert.deepEqual(events(),['boot','hello','complete','original','complete','original']);
  upgrade();
  await assert.rejects(pi.complete(request('crash'),target),{code:'BRIDGE_EXIT'});
  await until(()=>!router.ready);
  await until(()=>router.ready);
  await pi.complete(preview,target);
  await pi.complete(detail,target);
  assert.deepEqual(events().slice(-6),['boot','hello','complete','preview','complete','crop']);
});
