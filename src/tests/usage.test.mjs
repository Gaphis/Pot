import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { UsageMeter } from '../../bin/harness/usage.js';
import { JsonWriter } from '../../bin/harness/json-writer.js';
import { AdminEvents } from '../../bin/admin/events.js';
import { messageOrigin,originFor } from '../../bin/harness/turn.js';
import { openDatabase } from '../../bin/harness/sqlite.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { loadConfig } from '../../bin/harness/config.js';
import { BridgeError } from '../../bin/shared/errors.js';

function storage(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('../../tmp/usage-test-',import.meta.url)));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  return dir + '/token-usage.local.json';
}
function sample(usage, role = 'interest', failed = false) {
  return { role, target:{ provider:'deepseek',model:'deepseek-flash' }, failed, durationMs:12, usage };
}

test('measured attempts survive restart with scoped triggers and stable pagination',async t=>{
  const file=storage(t),meter=new UsageMeter(file);
  const origin=messageOrigin(['alice','bob','alice'].map(userId=>({groupId:'qq:1:group:room',userId})),'batch');
  assert.equal(origin.users.length,2);
  for(let i=1;i<=51;i++)meter.record({...sample({input:i,output:0}),origin,content:'private'});
  meter.record({...sample(undefined,'main',true),origin,failureCode:'PROVIDER_ERROR'});
  meter.record({...sample({input:0,output:0},'main',true),origin,failureCode:'EMPTY_RESPONSE'});
  const first=meter.requestPage();
  assert.equal(first.items.length,50);
  assert.equal(first.items[0].failureCode,'EMPTY_RESPONSE');
  assert.equal(first.items[0].usage.input,0);
  assert.deepEqual(first.items[0].origin,origin);
  assert.doesNotMatch(JSON.stringify(first),/private|alice|bob|group:room/);
  await meter.close();
  const restored=new UsageMeter(file);
  t.after(()=>restored.close());
  assert.deepEqual(restored.requestPage(),first);
  restored.record(sample({input:2,output:1}));
  assert.deepEqual(restored.requestPage(first.next).items.map(row=>row.usage.input),[2,1]);
  assert.equal(restored.requestPage(first.next).next,undefined);
  assert.equal(restored.snapshot().all.calls,54);
  assert.equal(restored.snapshot().all.missing,1);
});

test('malformed request and identity rows are isolated across pages, group totals and exports',async t=>{
  const file=storage(t),meter=new UsageMeter(file);
  const group='qq:1:group:room';
  const origin=messageOrigin([{groupId:group,userId:'alice'}],'direct');
  const event={...sample({input:2,output:1}),origin};
  meter.record(event);
  const db=openDatabase(file.replace(/\.json$/,'.requests.sqlite'));
  const insert=db.prepare('INSERT INTO requests(data) VALUES(?)');
  insert.run('not valid JSON');
  insert.run(JSON.stringify({time:Date.now(),origin,usage:{input:-1,output:1}}));
  db.prepare("UPDATE request_identities SET data='bad'").run();
  db.close();
  meter.record(event);
  t.after(()=>meter.close());
  const page=meter.requestPage();
  assert.deepEqual(page.items.map(r=>r.id),[4,1]);
  assert.match(page.warning,/2 条/);
  assert.equal(meter.groupUsage(group).all.totalTokens,6);
  assert.equal(meter.groupUsage(group).skipped,1);
  const report=meter.requestReport({});
  assert.equal(report.skipped,2);
  assert.equal(report.summary.calls,2);
  assert.match(meter.requestReport({mode:'identified'},true),/2 条损坏/);
  assert.doesNotMatch(meter.requestReport({mode:'anonymous'},true),/alice|not valid JSON/);
  assert.match(meter.snapshot().warning,/2 条/);
});

test('every request read path flushes recovered writes and the pending queue stays bounded',async t=>{
  const group='qq:1:group:room';
  const origin=messageOrigin([{groupId:group,userId:'alice'}],'direct');
  for (const read of [m=>m.requestPage().items.length,m=>m.groupUsage(group).all.calls,m=>m.requestReport({}).summary.calls]) {
    const parent=storage(t),meter=new UsageMeter(parent+'/usage.json');
    meter.record({...sample({input:2,output:1}),origin});
    mkdirSync(parent);
    assert.equal(read(meter),1);
    await meter.close();
  }
  const parent=storage(t),meter=new UsageMeter(parent+'/usage.json');
  for(let i=0;i<1002;i++) meter.record({...sample({input:i,output:1}),origin});
  mkdirSync(parent);
  assert.equal(meter.groupUsage(group).all.calls,1000);
  assert.match(meter.snapshot().warning,/丢弃 2 条/);
  await meter.close();
});

test('large reports use a read-only snapshot and enforce the export limit on matching rows',async t=>{
  const file=storage(t),meter=new UsageMeter(file);
  t.after(()=>meter.close());
  const group='qq:1:group:test';
  const origin=messageOrigin([{groupId:group,userId:'alice'}],'direct');
  meter.record({...sample({input:2,output:1}),origin});
  const db=openDatabase(file.replace(/\.json$/,'.requests.sqlite'));
  db.exec(`WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<20000)
    INSERT INTO requests(data) SELECT d.data FROM rows CROSS JOIN (SELECT data FROM requests WHERE id=1) d`);
  const indices=db.prepare('PRAGMA index_list(requests)').all();
  assert.ok(indices.some(index=>index.name==='requests_by_time'));
  db.close();
  const report=await meter.consoleReport({by:'scope'});
  assert.equal(report.summary.calls,20001);
  assert.equal((await meter.chatGroupUsage(group)).all.totalTokens,60003);
  await assert.rejects(meter.consoleReport({mode:'anonymous'},true),/20000/);
  const filtered=await meter.consoleReport({mode:'anonymous',through:2},true);
  assert.match(filtered,/\| 总计 \| 2 \|/);
});

test('identified Markdown uses one identity for older and newer requests in a single export',async t=>{
  const meter=new UsageMeter(storage(t));
  t.after(()=>meter.close());
  const group='qq:1:group:room';
  const origin=messageOrigin([{groupId:group,userId:'alice'}],'direct');
  meter.record({...sample({input:2,output:1}),origin});
  meter.record({...sample({input:2,output:1},'memory'),origin:originFor(group,'memory',origin.users)});
  const report=meter.requestReport({by:'user',mode:'identified'},true);
  assert.equal(report.match(/alice/g).length,3);
  assert.ok(!report.includes(origin.users[0]));
  assert.ok(!meter.requestReport({by:'user',mode:'anonymous'},true).includes('alice'));
});

test('statistics, drill-down and Markdown exports use the same measured snapshot and Beijing dates',async t=>{
  const file=storage(t),meter=new UsageMeter(file);
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-01T15:59:59Z')});
  const group='qq:123:group:private-room';
  const origin=messageOrigin(['alice','bob'].map(userId=>({groupId:group,userId})),'batch');
  const turnId='fe49de73-7a21-4d06-97dc-36bf7b328acc';
  const event={...sample({input:7,cacheRead:2,output:1},'interest'),origin,turnId,sessionTag:'123456abcdef'};
  meter.record(event);
  t.mock.timers.tick(1000);
  meter.record({...event,failed:true,failureCode:'EMPTY_RESPONSE',attempt:2,usage:{input:13,output:0}});
  meter.record({...event,usage:undefined});
  await meter.close();
  const restored=new UsageMeter(file);
  t.after(()=>restored.close());
  const report=restored.requestReport({by:'user'});
  assert.equal(report.summary.totalTokens,23);
  assert.equal(report.summary.calls,2);
  assert.equal(report.summary.empty,1);
  assert.equal(report.summary.retries,1);
  assert.deepEqual(report.groups.map(g=>g.totalTokens),[23,23]);
  assert.equal(restored.groupUsage(group).today.totalTokens,13);
  assert.equal(restored.groupUsage('qq:123:group:second').all.calls,0);
  assert.equal(restored.requestReport({to:'2027-01-01'}).summary.totalTokens,10);
  assert.equal(restored.requestReport({from:'2027-01-02',result:'retry'}).summary.totalTokens,13);
  const filter={by:'user',through:report.through,key:report.groups[0].key};
  restored.record({...event,usage:{input:999,output:1}});
  const anonymous=restored.requestReport({...filter,mode:'anonymous'},true);
  const identified=restored.requestReport({...filter,mode:'identified'},true);
  assert.match(anonymous,/^# Pot 请求用量 · 匿名/);
  assert.match(anonymous,/窗口1.*用户1/);
  assert.doesNotMatch(anonymous,/alice|bob|private-room|deepseek|fe49de73|123456abcdef|#[\w-]{12}|999/);
  assert.match(identified,/private-room.*alice、bob/);
  assert.match(identified,/fe49de73/);
  assert.doesNotMatch(identified,/999/);
  assert.doesNotMatch(JSON.stringify(report),/private-room|alice|bob/);
});

test('empty responses and failed attempts carry their actual usage without charging missing counters',async t=>{
  const meter=new UsageMeter(storage(t));
  t.after(()=>meter.close());
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  const attempts=[
    {text:'',usage:{input:30,output:0}},
    new BridgeError('PROVIDER_ERROR','secret',{input:7,output:2}),
    new BridgeError('NETWORK_ERROR','secret'),
  ];
  const router=new ModelRouter({...config,outputRetries:1},'deepseek',{deepseek:{async complete(){
    const attempt=attempts.shift();
    if (attempt instanceof Error) throw attempt;
    return attempt;
  }}},event=>meter.record(event));
  const input={kind:'direct',triggers:[{groupId:'ob11:1:private:2',userId:'2',id:'m',text:'question',attachments:[],timestamp:Date.now()}]};
  const ask=()=>router.ask('main',input,AbortSignal.timeout(2000));
  await assert.rejects(ask(),{code:'PROVIDER_ERROR'});
  await assert.rejects(ask(),{code:'NETWORK_ERROR'});
  const rows=meter.requestPage().items;
  assert.deepEqual(rows.map(r=>[r.attempt,r.failureCode,r.usage.input]),[[2,'PROVIDER_ERROR',7],[1,'EMPTY_RESPONSE',30]]);
  assert.equal(rows[0].origin.window,'private');
  assert.deepEqual(rows[0].origin,messageOrigin(input.triggers,'direct'));
  assert.equal(rows[0].sessionTag,rows[1].sessionTag);
  assert.equal(meter.snapshot().all.totalTokens,39);
});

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
  assert.deepEqual(meter.requestPage().items.map(row=>row.usage.input),[8,7]);
  await meter.close();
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

test('recent diagnostics keep only bounded failure metadata and stay out of the aggregate ledger',async t=>{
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

test('bounded failure diagnostics survive restart without model, scope, prompts or credentials',async t=>{
  const file=storage(t),diagnostics=file.replace(/\.json$/,'.diagnostics.json');
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-27T03:00Z')});
  const meter=new UsageMeter(file);
  const failure={...sample(undefined,'interest',true),gateGroup:'a123456789ab',content:'do-not-log',
    target:{model:'private-model',provider:'private-provider'},secret:'credential',
    failureCode:'INVALID_MODEL_OUTPUT',gateIssue:'focus',attempt:2,transport:{kind:'timeout',status:504,retryable:false}};
  for(let i=0;i<101;i++)meter.record({...failure,durationMs:i});
  meter.record({...failure,failureCode:'arbitrary raw message',gateIssue:'token-is-private',
    transport:{kind:'network',retryable:false,url:'http://private/'}});
  meter.record(sample(undefined,'memory'));
  await meter.flush();
  const disk=readFileSync(diagnostics,'utf8');
  assert.doesNotMatch(disk,/private|do-not-log|a123456789ab|credential|arbitrary raw message|model"|provider"/);
  if(process.platform!=='win32')assert.equal(statSync(diagnostics).mode&0o777,0o600);
  const reload=new UsageMeter(file);
  const snapshot=reload.snapshot();
  assert.equal(snapshot.session.calls,0);
  assert.equal(snapshot.recent.length,0);
  assert.equal(snapshot.diagnostics.length,100);
  assert.equal(snapshot.diagnostics[0].failed,false);
  assert.equal(snapshot.diagnostics[0].missing,true);
  assert.equal(snapshot.diagnostics[1].failureCode,'MODEL_ERROR');
  assert.equal(snapshot.diagnostics[1].transport,undefined);
  assert.match(snapshot.diagnostics[2].gateIssue,/focus/);
  assert.equal(snapshot.diagnostics[2].transport.status,504);
  assert.equal(snapshot.diagnostics[2].durationMs,100);
  assert.equal(snapshot.today.failedMissing,102);
  assert.equal(snapshot.today.missing,103);
  t.mock.timers.tick(7*86400000);
  assert.deepEqual(reload.snapshot().diagnostics,[]);
  await reload.flush();
  assert.deepEqual(JSON.parse(readFileSync(diagnostics)),[]);
});

test('reasoning is an optional subset of measured output and never charged twice',async t=>{
  const file=storage(t);
  const meter=new UsageMeter(file);
  meter.record(sample({input:8,output:20,reasoningTokens:16}));
  meter.record(sample({input:3,output:12}));
  meter.record(sample({input:1,output:6,reasoningTokens:12}));
  await meter.flush();
  const row=new UsageMeter(file).snapshot().today.interest;
  assert.deepEqual([row.output,row.totalTokens,row.splitCalls,row.splitOutput,row.reasoningTokens],[38,50,1,20,16]);
});

test('invalid durations retain diagnostics and the last expiry updates an idle delta cursor',async t=>{
  const file=storage(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-27T03:00Z')});
  let notifications=0;
  const meter=new UsageMeter(file,()=>notifications++);
  for (const durationMs of [NaN,-1,Infinity]) meter.record({...sample(undefined,'interest',true),durationMs});
  assert.deepEqual(meter.snapshot().diagnostics.map(e=>e.durationMs),[0,0,0]);
  await meter.flush();
  t.mock.timers.tick(7*86400000-1);
  meter.rollDay();
  const version=meter.version,before=notifications;
  t.mock.timers.tick(1);
  assert.ok(notifications>before);
  assert.ok(meter.version>version);
  assert.deepEqual(meter.snapshot().diagnostics,[]);
  await meter.close();
  assert.deepEqual(JSON.parse(readFileSync(file.replace(/\.json$/,'.diagnostics.json'),'utf8')),[]);
});

test('invalid, oversized and non-file diagnostics remain untouched and issue a warning',async t=>{
  for (const original of ['invalid',' '.repeat(128*1024+1),null]) {
    const file=storage(t),diagnostics=file.replace(/\.json$/,'.diagnostics.json');
    if(original===null)mkdirSync(diagnostics);else writeFileSync(diagnostics,original);
    const meter=new UsageMeter(file);
    assert.match(meter.snapshot().warning,/诊断文件异常/);
    meter.record(sample(undefined,'interest',true));
    assert.equal(meter.snapshot().diagnostics.length,1);
    await meter.close();
    if (original===null) assert.ok(statSync(diagnostics).isDirectory());
    else assert.equal(readFileSync(diagnostics,'utf8'),original);
  }
});
