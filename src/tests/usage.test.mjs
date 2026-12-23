import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { UsageMeter } from '../../bin/harness/usage.js';

function storage(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('../../tmp/usage-test-',import.meta.url)));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return dir + '/token-usage.local.json';
}
function sample(usage, role = 'interest', failed = false) {
  return { role, target:{ provider:'deepseek',model:'deepseek-flash' }, failed, durationMs:12, usage };
}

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

test('Beijing midnight rolls only daily counters, persisted usage excludes recent samples and user content', t => {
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
  const { all, today, recent, session, day } = new UsageMeter(file).snapshot();
  assert.equal(day, '2026-12-20');
  assert.equal(all.totalTokens,55);
  assert.equal(today.totalTokens,11);
  assert.equal(session.calls,0);
  assert.deepEqual(recent,[]);
  assert.doesNotMatch(readFileSync(file,'utf8'),/private|userId|alice|recent|durationMs|time/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077,0);
});

test('unreadable history is preserved and a failed disk write does not stop accounting', t => {
  const file = storage(t);
  writeFileSync(file,'invalid');
  for (const path of [file, file + '/bad']) {
    const meter = new UsageMeter(path);
    meter.record(sample({input:2,output:1}));
    assert.ok(meter.snapshot().warning);
    assert.equal(meter.snapshot().session.totalTokens,3);
    assert.equal(readFileSync(file,'utf8'),'invalid');
  }
});

test('empty or cleared ledger starts from zero and accepts fresh usage without a baseline',t=>{
  const file=storage(t);
  const old=new UsageMeter(file);
  old.record(sample({input:240000,cacheRead:128,output:21}));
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
  const reloaded=new UsageMeter(file).snapshot();
  assert.equal(reloaded.all.totalTokens,110);
  assert.equal(reloaded.all.chat.hitRate,0.95);
  assert.equal(reloaded.today.calls,1);
  assert.equal(reloaded.session.calls,0);
});

test('only conversational main requests affect chat rates, task totals persist and routing metadata is transient',t=>{
  const file=storage(t);
  const meter=new UsageMeter(file);
  for(const task of ['chat','accepted','finished','full']){
    meter.record({...sample({input:100,cacheRead:task==='chat'?900:0,output:12},'main'),task,routing:'reused'});
  }
  const {session,recent}=meter.snapshot();
  assert.equal(recent[0].routing,'reused');
  assert.equal(session.main.hitRate,0.9);
  assert.equal(session.chat.hitRate,0.9);
  assert.equal(session.drawingText.calls,3);
  assert.equal(session.hitRate,900/1300);
  assert.equal(session.rows.length,4);
  assert.deepEqual(new UsageMeter(file).snapshot().all,session);
  assert.doesNotMatch(readFileSync(file,'utf8'),/routing|reused|sessionId/);
});

test('legacy usage without retry counters retains exact chat rates independently of vision',t=>{
  const file=storage(t);
  const initial=new UsageMeter(file);
  initial.record(sample({input:10,cacheRead:90,output:1},'main',true));
  const data=JSON.parse(readFileSync(file,'utf8'));
  for(const item of [...data.all,...data.today])delete item.retries;
  writeFileSync(file,JSON.stringify(data));
  const meter=new UsageMeter(file);
  meter.record({...sample({input:5,cacheRead:95,output:2},'main'),attempt:2});
  meter.record(sample({input:300,cacheRead:0,output:20},'vision'));
  const snapshot=new UsageMeter(file).snapshot();
  assert.equal(snapshot.warning,'');
  assert.equal(snapshot.all.chat.hitRate,185/200);
  assert.equal(snapshot.all.hitRate,185/500);
  assert.equal(snapshot.all.vision.hitRate,0);
  assert.equal(snapshot.all.main.retries,1);
  assert.equal(snapshot.all.retries,1);
  assert.equal(snapshot.session.chat.hitRate,null);
});
