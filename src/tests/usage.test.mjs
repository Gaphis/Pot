import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { UsageMeter } from '../../bin/harness/usage.js';
import { JsonWriter } from '../../bin/harness/json-writer.js';
import { AdminEvents } from '../../bin/admin/events.js';

function storage(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('../../tmp/usage-test-',import.meta.url)));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return dir + '/token-usage.local.json';
}
function sample(usage, role = 'interest', failed = false) {
  return { role, target:{ provider:'deepseek',model:'deepseek-flash' }, failed, durationMs:12, usage };
}

test('continuous updates coalesce on a fixed deadline, including updates during a write', async t=>{
  const file=storage(t);
  t.mock.timers.enable({apis:['setTimeout']});
  let value=0,writes=0;
  const writer=new JsonWriter(file,()=>{writes++;return {value};},()=>{});
  for(let i=0;i<50;i++){
    value++;
    writer.changed();
    t.mock.timers.tick(19);
  }
  assert.equal(writes,0);
  assert.equal(existsSync(file),false);
  t.mock.timers.tick(50);
  await Promise.resolve();
  assert.equal(writes,1);
  value++;
  writer.changed();
  await Promise.all([writer.flush(),writer.flush()]);
  assert.equal(writes,2);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{value:51});
});

test('failed persistence keeps counters in memory and retries without losing updates',async t=>{
  const parent=storage(t),file=parent+'/ledger.json';
  const meter=new UsageMeter(file);
  meter.record(sample({input:7,output:1}));
  await meter.flush();
  assert.ok(meter.snapshot().warning);
  mkdirSync(parent);
  meter.record(sample({input:8,output:2}));
  await meter.flush();
  assert.equal(meter.snapshot().warning,'');
  assert.equal(new UsageMeter(file).snapshot().all.totalTokens,18);
});

test('cache rates weight reported input only and usage on failed requests counts once', () => {
  const meter = new UsageMeter();
  meter.record(sample({ input:5, cacheRead:12, cacheWrite:3, output:4, totalTokens:24 }));
  meter.record(sample({ input:10, cacheRead:0, output:2, cacheReported:true }, 'main', true));
  meter.record(sample({ input:6, cacheRead:0, cacheWrite:0, output:3, cacheReported:false }));
  meter.record(sample(undefined,'main',true));
  const { session:s, recent } = meter.snapshot();
  assert.deepEqual([s.inputTokens,s.output,s.totalTokens], [36,9,45]);
  assert.deepEqual([s.cacheRead,s.cacheWrite,s.uncached,s.unclassified], [12,3,15,6]);
  assert.equal(s.hitRate, 12 / 30);
  assert.deepEqual([s.calls,s.missing,s.failed], [4,1,2]);
  assert.deepEqual(s.rows.map(r => [r.role,r.hitRate]), [['interest',0.6],['main',0]]);
  assert.equal(recent[0].missing,1);
  assert.equal(recent[1].hitRate,null);
});

test('Beijing midnight rolls only daily counters, persisted usage excludes recent samples and user content', async t => {
  const file = storage(t);
  t.mock.timers.enable({ apis:['Date'], now:Date.parse('2026-12-19T15:59:59Z') });
  const meter = new UsageMeter(file);
  for (let i=0; i<22; i++) meter.record({...sample({input:1,output:1}), content:'private',userId:'alice'});
  assert.equal(meter.snapshot().recent.length,20);
  assert.equal(meter.snapshot().day,'2026-12-19');
  t.mock.timers.tick(1000);
  assert.equal(meter.rollDay(),true);
  assert.equal(meter.rollDay(),false);
  assert.equal(meter.snapshot().today.calls,0);
  meter.record(sample({input:10,output:1},'main'));
  assert.equal(meter.snapshot().session.calls,23);
  await meter.flush();
  const { all, today, recent, session, day } = new UsageMeter(file).snapshot();
  assert.equal(day, '2026-12-20');
  assert.equal(all.totalTokens,55);
  assert.equal(today.totalTokens,11);
  assert.equal(session.calls,0);
  assert.deepEqual(recent,[]);
  assert.doesNotMatch(readFileSync(file,'utf8'),/private|userId|alice|recent|durationMs|time/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077,0);
});

test('unreadable history is preserved and a failed disk write does not stop accounting', async t => {
  const file = storage(t);
  writeFileSync(file,'invalid');
  for (const path of [file, file + '/bad']) {
    const meter = new UsageMeter(path);
    meter.record(sample({input:2,output:1}));
    await meter.flush();
    assert.ok(meter.snapshot().warning);
    assert.equal(meter.snapshot().session.totalTokens,3);
    assert.equal(readFileSync(file,'utf8'),'invalid');
  }
});

test('empty or cleared ledger starts from zero and accepts fresh usage without a baseline',async t=>{
  const file=storage(t);
  const old=new UsageMeter(file);
  old.record(sample({input:240000,cacheRead:128,output:21}));
  await old.flush();
  rmSync(file);
  const meter=new UsageMeter(file);
  const initial=meter.snapshot();
  assert.equal('period' in initial,false);
  assert.deepEqual(initial.recent,[]);
  for(const stat of [initial.today,initial.session,initial.all]){
    assert.equal(stat.calls,0);
    assert.equal(stat.totalTokens,0);
    assert.equal(stat.hitRate,null);
    assert.equal(stat.chat.hitRate,null);
  }
  meter.record(sample({input:5,cacheRead:95,output:10},'main'));
  await meter.flush();
  const reloaded=new UsageMeter(file).snapshot();
  assert.equal(reloaded.all.totalTokens,110);
  assert.equal(reloaded.all.chat.hitRate,0.95);
  assert.equal(reloaded.today.calls,1);
  assert.equal(reloaded.session.calls,0);
});

test('only conversational main requests affect chat rates, task totals persist and routing metadata is transient',async t=>{
  const file=storage(t);
  const meter=new UsageMeter(file);
  for(const task of ['chat','accepted','finished','full']){
    meter.record({...sample({input:100,cacheRead:task==='chat'?900:0,output:12},'main'),task,routing:'reused'});
  }
  const {session,recent}=meter.snapshot();
  assert.equal(recent[0].routing,'reused');
  assert.equal(session.main.hitRate,0.9);
  assert.equal(session.chat.hitRate,0.9);
  await meter.flush();
  assert.equal(session.drawingText.calls,3);
  assert.equal(session.hitRate,900/1300);
  assert.equal(session.rows.length,4);
  assert.deepEqual(new UsageMeter(file).snapshot().all,session);
  assert.doesNotMatch(readFileSync(file,'utf8'),/routing|reused|sessionId/);
});

test('legacy usage without retry counters retains exact chat rates independently of vision',async t=>{
  const file=storage(t);
  const initial=new UsageMeter(file);
  initial.record(sample({input:10,cacheRead:90,output:1},'main',true));
  await initial.flush();
  const data=JSON.parse(readFileSync(file,'utf8'));
  for(const item of [...data.all,...data.today])delete item.retries;
  writeFileSync(file,JSON.stringify(data));
  const meter=new UsageMeter(file);
  meter.record({...sample({input:5,cacheRead:95,output:2},'main'),attempt:2});
  meter.record(sample({input:300,cacheRead:0,output:20},'vision'));
  await meter.flush();
  const snapshot=new UsageMeter(file).snapshot();
  assert.equal(snapshot.warning,'');
  assert.equal(snapshot.all.chat.hitRate,185/200);
  assert.equal(snapshot.all.hitRate,185/500);
  assert.equal(snapshot.all.vision.hitRate,0);
  assert.equal(snapshot.all.main.retries,1);
  assert.equal(snapshot.all.retries,1);
  assert.equal(snapshot.session.chat.hitRate,null);
});

test('recent diagnostics keep only bounded failure metadata and never persist it',async t=>{
  const file=storage(t),meter=new UsageMeter(file);
  meter.record({...sample(undefined,'main',true),attempt:1,failureCode:'RATE_LIMITED',retryDelayMs:2500,
    transport:{kind:'rate_limit',status:429,retryAfterMs:2000,retryable:true}});
  meter.record({...sample({input:2,output:1},'main'),attempt:2,retryCause:'RATE_LIMITED'});
  meter.record({...sample(undefined,'web',true),attempt:1,failureCode:'private raw failure',
    transport:{kind:'network',status:503,retryable:true,url:'https://private.invalid/'}});
  const recent=meter.snapshot().recent;
  assert.equal(recent[2].failureCode,'RATE_LIMITED');
  assert.equal(recent[2].retryDelayMs,2500);
  assert.deepEqual(recent[2].transport,{kind:'rate_limit',status:429,retryAfterMs:2000,retryable:true});
  assert.equal(recent[0].failureCode,undefined);
  assert.equal(recent[0].transport,undefined);
  assert.equal(recent[1].retryCause,'RATE_LIMITED');
  assert.equal(recent[1].attempt,2);
  await meter.flush();
  assert.doesNotMatch(readFileSync(file,'utf8'),/RATE_LIMITED|retryDelay|retryCause|transport|private|url/);
});

test('admin model diagnostics coalesce repeated failures and report a later recovery without raw errors',()=>{
  const events=new AdminEvents();
  const failed={...sample(undefined,'main',true),attempt:1,failureCode:'RATE_LIMITED',retryDelayMs:1500,
    transport:{kind:'rate_limit',status:429,retryAfterMs:1000,retryable:true},message:'private response'};
  events.usage(failed);
  events.usage(failed);
  assert.equal(events.entries.log.length,1);
  assert.match(events.entries.log[0].text,/主回复.*服务限流.*RATE_LIMITED.*HTTP 429.*1\.5 秒后重试.*重复 2 次/);
  events.usage({...sample({input:1,output:1},'main'),attempt:2,retryCause:'RATE_LIMITED'});
  assert.match(events.entries.log[1].text,/主回复.*服务限流.*第 2 次尝试成功/);
  events.usage({...sample(undefined,'web',true),failureCode:'private response body'});
  assert.match(events.entries.log[2].text,/WebFetch.*模型调用失败.*最终失败/);
  assert.doesNotMatch(JSON.stringify(events.entries.log),/private response|body/);
});

test('network, missing credential and unknown model codes remain observable through the safe whitelist',()=>{
  const meter=new UsageMeter(),events=new AdminEvents();
  for(const [failureCode,label] of [
    ['NETWORK_ERROR','网络连接失败'],['NO_KEY','凭据未配置'],['UNKNOWN_MODEL','模型不可用'],
  ]) {
    const event={...sample(undefined,'interest',true),failureCode};
    meter.record(event);
    events.usage(event);
    assert.match(events.entries.log.at(-1).text,new RegExp(label+'.*'+failureCode));
  }
  assert.deepEqual(meter.snapshot().recent.map(row=>row.failureCode),
    ['UNKNOWN_MODEL','NO_KEY','NETWORK_ERROR']);
});

test('gate issues are whitelisted, retry costs and prefix counters survive restart without raw diagnostics',async t=>{
  const file=storage(t),meter=new UsageMeter(file);
  meter.record({...sample({input:20,cacheRead:35,output:8},'interest',true),attempt:1,
    failureCode:'INVALID_MODEL_OUTPUT',gateIssue:'focus',historyPrefix:{blocks:2,matched:0,settingsChanged:true}});
  meter.record({...sample({input:10,cacheRead:20,output:2}),attempt:2,historyPrefix:{blocks:2,matched:2}});
  meter.record({...sample(undefined,'interest',true),gateIssue:'untrusted diagnostic',failureCode:'unknown details'});
  const {recent,session}=meter.snapshot();
  assert.match(recent[2].gateIssue,/focus/);
  assert.equal(recent[0].gateIssue,undefined);
  assert.equal(session.interest.failed,2);
  assert.equal(session.rows[0].failures[recent[2].gateIssue],1);
  assert.equal(session.rows[0].failures.MODEL_ERROR,1);
  assert.doesNotMatch(JSON.stringify({recent,session}),/untrusted diagnostic|unknown details/);
  await meter.flush();
  assert.doesNotMatch(readFileSync(file,'utf8'),/focus|diagnostic|INVALID_MODEL_OUTPUT|failures/);
  const {interest}=new UsageMeter(file).snapshot().today;
  assert.deepEqual([interest.prefixChecks,interest.prefixChanges,interest.retryTokens,interest.retryUncached],[2,1,32,10]);
});
