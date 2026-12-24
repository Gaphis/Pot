import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { renameSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { ModelContexts } from '../../bin/admin/model-contexts.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { Harness } from '../../bin/harness/harness.js';
import { loadConfig } from '../../bin/harness/config.js';
import { messageSchema } from '../../bin/harness/contracts.js';

const config = loadConfig(new URL('../../config/harness.json',import.meta.url));
const groupId = 'qq:123:group:private-group';
const message = (id,text) => messageSchema.parse({groupId,id,text,userId:'test-member',mentionedBot:true});
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(),'pot-context-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function start(dir) {
  const store = new ModelContexts(dir,7);
  const calls=[],sent=[];
  const models = new ModelRouter(config,'deepseek',{deepseek:{
    async complete(request) {
      const data = JSON.parse(request.content);
      calls.push({role:request.role,id:request.cacheSessionId,data});
      return {text:JSON.stringify(request.role==='interest'
        ? {reply:true,needRag:false} : {text:'confirmed test answer'})};
    },
  }},undefined,undefined,key=>store.session(key));
  const host = new Harness(config,{models,openHistory:store.open.bind(store),
    output:{async send(r){sent.push(r);return {id:'sent-'+r.replyToId};}}});
  return {host,store,calls,sent,models};
}

test('a new host restores the same model IDs and prior context without replaying work or crossing rooms',async t=>{
  const dir=workspace(t);
  const a=start(dir);
  a.host.receive(message('first','first private turn'));
  await a.host.flush();
  const vision=a.models.visionSession('scope');
  await a.store.flush();
  assert.equal(a.store.warning,'');
  assert.equal(a.calls.length,2);
  for(const name of readdirSync(dir)){
    const path=join(dir,name);
    if(process.platform!=='win32')assert.equal(statSync(path).mode & 0o077,0);
    const data=readFileSync(path);
    for(const value of ['first private turn','confirmed test answer','private-group',vision,...a.calls.map(c=>c.id)]){
      assert.ok(!data.includes(value));
    }
  }
  const b=start(dir);
  assert.equal(b.models.visionSession('scope'),vision);
  assert.notEqual(b.models.visionSession('another-scope'),vision);
  assert.equal(b.sent.length,0);
  assert.equal(b.host.messages.get(groupId,'first'),undefined);
  b.host.receive(message('second','new turn'));
  await b.host.flush();
  assert.deepEqual(b.calls.map(c=>c.id),a.calls.map(c=>c.id));
  assert.deepEqual(b.calls.map(c=>c.data.triggerIds),[['second'],['second']]);
  assert.deepEqual(b.calls[0].data.messages.map(m=>m.text),['first private turn','confirmed test answer','new turn']);
  assert.deepEqual(b.calls[1].data.messages.map(m=>m.text),['first private turn','confirmed test answer','new turn']);
  assert.equal(b.host.gateHistories.get(groupId).stats().restored,2);
  assert.equal(b.calls[0].data.messages[1].isSelf,true);
  assert.equal(b.host.mainHistories.get(groupId).stats().restored,2);
  assert.equal(b.sent.length,1);
  b.host.receive({...message('third','another room'),groupId:'qq:456:group:private-group'});
  await b.host.flush();
  assert.notEqual(b.calls[3].id,b.calls[1].id);
  assert.deepEqual(b.calls[3].data.messages.map(m=>m.text),['another room']);
  const pending=b.store.flush();
  b.store.forget(groupId);
  await pending;
  const next=b.store.open(groupId,'main');
  assert.equal(next.stats().retained,0);
  assert.notEqual(next.cacheSessionId,b.calls[1].id);
});

test('compaction, summary and the independent compactor ID survive serialization',()=>{
  const a=new GateHistory('main');
  const first=message('1','text '.repeat(600));
  a.admit([first],40);
  const second=message('2','new');
  a.admit([second],41);
  const prepared=a.prepare('model','direct',[second],3072,128,{profile:'one-off profile'});
  assert.ok(prepared.compaction);
  prepared.compaction.refine('restored summary');
  const saved=a.snapshot();
  assert.ok(!JSON.stringify(saved).includes('one-off profile'));
  assert.throws(()=>new GateHistory('interest',saved));
  const b=new GateHistory('main',saved);
  assert.equal(b.compactSessionId,a.compactSessionId);
  assert.equal(b.cacheSessionId,a.cacheSessionId);
  const third=message('3','after restart');
  b.admit([third],1);
  const next=JSON.parse(b.prepare('model','direct',[third],8192,128).content);
  assert.equal(next.historySummary.text,'restored summary');
  assert.deepEqual(next.messages.map(m=>m.text),['new','after restart']);
});

test('invalid or expired snapshots start fresh and never supply corrupted model input',async t=>{
  const dir=workspace(t);
  const a=start(dir);
  a.host.receive(message('first','private'));
  await a.host.flush();
  await a.store.flush();
  const files=readdirSync(dir).filter(f=>f.endsWith('.bin')).map(f=>join(dir,f));
  assert.equal(files.length,2);
  const data=readFileSync(files[0]);
  data[data.length-1]^=1;
  writeFileSync(files[0],data);
  utimesSync(files[1],0,0);
  const b=start(dir);
  for(const role of ['interest','main'])assert.equal(b.store.open(groupId,role).stats().retained,0);
  assert.match(b.store.warning,/无法恢复/);
});

test('a failed snapshot retries without another message and never restores a forgotten group',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const dir=workspace(t), store=new ModelContexts(dir,7);
  const keep=store.open(groupId,'main');
  keep.append(message('1','keep'));
  store.open('remove','interest').append({...message('2','remove'),groupId:'remove'});
  const saved=dir+'-moved';
  renameSync(dir,saved);
  try {
    await store.flush();
    assert.match(store.warning,/写入失败/);
  } finally { renameSync(saved,dir); }
  store.forget('remove');
  t.mock.timers.tick(3000);
  await store.writing;
  assert.equal(store.warning,'');
  const next=new ModelContexts(dir,7);
  assert.equal(next.open(groupId,'main').restored,1);
  assert.equal(next.open('remove','interest').restored,0);
});
