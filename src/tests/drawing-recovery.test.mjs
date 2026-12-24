import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DrawTokens } from '../../bin/admin/draw-tokens.js';
import { AdminEvents } from '../../bin/admin/events.js';
import { BridgeError } from '../../bin/bridge/protocol.js';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { MentionAgent } from '../../bin/harness/mention.js';
import { DrawingQueues } from '../../bin/harness/drawings.js';
import { directRouter } from './role-fixtures.mjs';

const groupId = 'qq:123:group:G';
const userId = 'alice';
const config = loadConfig(new URL('../../config/harness.json',import.meta.url));
const png = Buffer.from('89504e470d0a1a0a00000000','hex');
const task = {groupId,userId,messageId:'request',prompt:'private-prompt'};

test('long QQ drawings are collected only by the same user in the same group, without regenerating', async t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const events=new AdminEvents(), sent=[];
  let jobs=0, fail=false;
  const drawings=new DrawingQueues(config.drawing,{codex:{async generate(){
    ++jobs;
    t.mock.timers.tick(300000);
    return png;
  }}},events.changed,events.drawingIssue);
  const models=directRouter(config), mentions=new MentionAgent(models,config);
  let bindings=0;
  const host=new Harness(config,{drawings,models,mentions,drawingImages:{
    cachedDrawing:()=> '戴草帽的猫',
    async bindDrawing(message, image){
      ++bindings;
      assert.equal(message.id,'returned');
      assert.equal(image,png);
    },
  },output:{async send(r){
    if(fail)throw new BridgeError('QQ_SEND_502','server secret');
    sent.push(r);
    return {id:r.replyToId==='mine'?'returned':'msg'+sent.length};
  }}});
  const send=async(id,text='/draw result',patch={})=>{
    host.receive({id,text,groupId,userId,timestamp:Date.now(),...patch});
    await host.flush();
  };
  await send('first','/draw private-prompt');
  assert.equal(sent.length,1);
  assert.equal(sent[0].sequence,1);
  assert.match(events.entries.log.at(-1).text,/QQ_REPLY_EXPIRED/);
  assert.doesNotMatch(JSON.stringify(events.entries),/private-prompt|alice|qq:123/);
  await send('other',undefined,{userId:'bob'});
  await send('elsewhere',undefined,{groupId:'qq:123:group:other'});
  assert.ok(sent.slice(1).every(r=>r.segments[0].type==='text'));
  fail=true;
  await send('retry');
  assert.equal(host.gateHistories.size,0);
  assert.equal(host.mainHistories.get(groupId)?.stats().retained ?? 0,0);
  assert.equal(bindings,0);
  assert.match(events.entries.log.at(-1).text,/QQ_SEND_502/);
  assert.doesNotMatch(JSON.stringify(events.entries),/server secret/);
  fail=false;
  await send('mine');
  assert.equal(sent.at(-1).replyToId,'mine');
  assert.deepEqual(sent.at(-1).segments,[{type:'image',data:png}]);
  await send('again');
  assert.equal(sent.at(-1).segments[0].type,'text');
  assert.equal(jobs,1);
  assert.equal(bindings,1);
  for (const map of [host.mainHistories,host.gateHistories,mentions.histories]) {
    assert.equal(map.size,1);
    const rows=map.get(groupId).snapshot().rows;
    assert.equal(rows.length,1);
    const reply=JSON.parse(rows[0]);
    assert.ok(reply.isSelf);
    assert.equal(reply.id,'returned');
    assert.equal(reply.replyToId,'mine');
    assert.equal(reply.attachments[0].description,'戴草帽的猫');
    assert.doesNotMatch(rows[0],/private-prompt|\/draw|base64/);
  }
});

test('ambiguous deliveries are never retried automatically and retained images expire or are cleared on revocation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const issues=[];
  const queue=new DrawingQueues(config.drawing,{codex:{generate:async()=>png}},()=>{},e=>issues.push(e));
  let attempts=0;
  const render=async()=>{
    queue.offer(task,()=>true,async()=>{
      attempts++;
      throw new BridgeError('SENSITIVE-API-VALUE','secret');
    }).start();
    await queue.idle();
  };
  await render();
  assert.equal(attempts,1);
  assert.equal(issues[0].code,'DRAW_FAILED');
  assert.equal(issues[0].retained,true);
  assert.doesNotMatch(JSON.stringify(issues),/SENSITIVE|secret|private-prompt/);
  t.mock.timers.tick(3600001);
  assert.equal(await queue.results.retrieve(task,true,assert.fail),false);
  await render();
  queue.cancelGroups(g=>g===groupId);
  assert.equal(await queue.results.retrieve(task,true,assert.fail),false);
  assert.equal(attempts,2);
});

test('named results require current authorization, and failures report stages without provider error text',async()=>{
  const issues=[];
  const provider={async generate(r){if(!r.model)throw new Error('private address');return png;}};
  const queue=new DrawingQueues(config.drawing,{codex:provider,endpoints:new Map([['custom',provider]])},()=>{},e=>issues.push(e));
  queue.offer({...task,model:'custom'},()=>true,async()=>{throw Error('private address');}).start();
  queue.offer(task,()=>true,async image=>{assert.equal(image,undefined);}).start();
  await queue.idle();
  assert.deepEqual(issues.map(i=>i.stage).sort(),['delivery','render']);
  assert.doesNotMatch(JSON.stringify(issues),/private address/);
  assert.equal(await queue.results.retrieve(task,false,assert.fail),false);
  assert.equal(await queue.results.retrieve(task,true,async img=>assert.equal(img,png)),true);
});

test('strong group tokens bind once and five failed guesses throttle only the caller across rooms and restarts',t=>{
  const root=mkdtempSync(join(tmpdir(),'pot-draw-auth-'));
  let store=new DrawTokens(root);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  t.mock.timers.enable({apis:['Date'],now:1800000000000});
  const token='fixture-credential-only-0123456789abcdef';
  const other='other-credential-only-0123456789abcdef';
  for(const bad of ['a','x'.repeat(64),'abcdefgh'.repeat(5),'abc def'.repeat(8)])assert.throws(()=>store.add(bad));
  assert.ok(store.add(token));
  assert.ok(store.add(other));
  const access=(name,scope=groupId)=>store.forUser({groupId:scope,userId:name},()=>{});
  for(let n=0;n<5;n++)assert.equal(access(userId).register('bad'+n),false);
  assert.equal(access(userId,'qq:123:friend:alice').register(token),false);
  assert.ok(access('bob').register(other));
  store.close();
  store=new DrawTokens(root);
  assert.equal(access(userId,'qq:123:group:B').register(token),false);
  t.mock.timers.tick(600001);
  assert.ok(access(userId).register(token));
  assert.ok(access(userId,'qq:123:group:B').registered());
  assert.equal(access('charlie').register(token),false);
  assert.equal(readFileSync(join(root,'draw-tokens.sqlite')).includes(token),false);
});
