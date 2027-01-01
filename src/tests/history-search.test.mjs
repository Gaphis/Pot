import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../../bin/harness/config.js';
import {GroupArchive} from '../../bin/harness/group-archive.js';
import {searchHistory} from '../../bin/harness/history-search.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {mainTools} from '../../bin/harness/main-tools.js';
import {shortId} from '../../bin/harness/gate-history.js';
import {tool} from './tool-fixtures.mjs';

const group='qq:1:group:test';
const alice='synthetic-member-001', bob='synthetic-member-002';
const at=Date.parse('2026-12-01T12:00:00+08:00');
const msg=(id,text,extra={})=>({groupId:group,userId:alice,id:String(id),text,timestamp:at,attachments:[],...extra});
const exact={sender:'me',from:'2026-12-01 12:00',to:'2026-12-01 12:05'};
test('a room-scoped reader can rank memory records and enforce the current visibility boundary',async()=>{
  const anchor=msg('ask','search');
  const rows=[{seq:2,id:'recent',at,sender:null,body:'hello',clipped:0},
    {seq:1,id:'old',at:at-1000,sender:null,body:'hello',clipped:0}];
  let cutoff=0,hidden=false;
  const open=()=>({
    cutoff,anchor:()=>({seq:3,hidden}),recent:before=>rows.filter(row=>row.seq<before && row.at>=cutoff),
    media:()=>[],
  });
  const query=()=>searchHistory(open,anchor,anchor.id,{name:'history_fuzzy',args:{query:'hello'}},AbortSignal.timeout(1000));
  assert.equal((await query()).items.length,2);
  cutoff=at;
  assert.equal((await query()).items.length,1);
  hidden=true;
  await assert.rejects(query(),{code:'HISTORY_UNAVAILABLE'});
});

function setup(t,{choice,rank,days,overrides,needRag=false,answer}={}) {
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  config.tools={byModel:{},byGroup:{},providers:{},disabled:['recall_memory']};
  const dir=mkdtempSync(join(tmpdir(),'pot-search-'));
  const archive=new GroupArchive(dir,()=>true,()=>assert.fail('archive error'),days);
  const sent=[],calls=[],tasks=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r) {
    const data=JSON.parse(r.content);
    calls.push({...r,data});
    if (r.role==='interest')return {text:JSON.stringify({reply:true,reason:'直接请求',needRag})};
    if (r.role==='rag')return {text:JSON.stringify(await rank?.(data) ?? {indexes:[0]})};
    if (needRag && !data.followUp && !data.toolFeedback) return tool('recall_memory',{});
    if (!data.toolFeedback && choice) return typeof choice==='function'?choice(data):choice;
    if (answer && data.toolFeedback) return {text:JSON.stringify({text:answer(data.toolFeedback.data)})};
    return {text:'{"text":"查好了"}'};
  }}});
  const host=new Harness(config,{models,archive,output:{async send(r){sent.push(r);}},onTask:t=>tasks.push(t),...overrides});
  const ask=async(extra={})=>{
    const m=msg('ask','帮我查查',{mentionedBot:true,timestamp:Date.now(),...extra});
    archive.receive(m); host.receive(m); await host.flush();
  };
  t.after(async()=>{await host.stop();archive.close();rmSync(dir,{recursive:true,force:true});});
  return {host,archive,config,calls,sent,tasks,ask};
}

test('history_exact is a scoped native tool with a Beijing half-open interval, one receipt and no replay',async t=>{
  const {calls,archive,sent,ask}=setup(t,{choice:tool('history_exact',exact)});
  archive.receive(msg('early','too early',{timestamp:at-1}));
  archive.receive(msg(1,'刚好十二点'));
  archive.receive(msg(2,'different speaker',{userId:bob}));
  archive.receive(msg(3,'different room',{groupId:'qq:1:group:H'}));
  archive.receive(msg(4,'撤回原文'));
  archive.withdraw(group,'4');
  archive.receive(msg(5,'最后一秒',{timestamp:at+299999,attachments:[{id:'temp-secret',kind:'image/png'}]}));
  archive.receive(msg(6,'exclusive end',{timestamp:at+300000}));
  archive.close();
  await ask();
  assert.deepEqual(calls.map(r=>r.role),['interest','main','main']);
  assert.deepEqual(calls[1].tools.map(s=>s.name),['history_exact','history_fuzzy','topic_summary','group_recap']);
  assert.ok(calls[1].data.now);
  assert.equal(calls[2].tools,undefined);
  const {items,status}=calls[2].data.toolFeedback.data;
  assert.equal(status,'complete');
  assert.deepEqual(items.map(i=>i.text),['刚好十二点','最后一秒']);
  assert.deepEqual(items[1].media,['image']);
  assert.doesNotMatch(JSON.stringify(items),/secret|synthetic-|[0-9a-f]{64}/);
  assert.deepEqual(sent.map(s=>s.sequence),[1,2]);
  assert.equal(sent[1].segments[0].text,'查好了');
});

test('history_exact supports visible scoped aliases and rejects invented scopes, invalid times, private rooms and expired rows',async t=>{
  const {archive,config,ask,calls}=setup(t,{days:1});
  const anchor=msg('ask','now',{timestamp:at+3*86400000});
  const turn={historyEnabled:true,triggers:[anchor],kind:'direct'};
  const bind=args=>mainTools.resolve(turn,config.tools,'m').bind({name:'history_exact',arguments:args});
  for (const fields of [{group:'other'},{sql:'select 1'},{from:'12:00'},{from:'23:30',to:'00:15'},
    {from:'17:00',to:'25:00'},{from:exact.to},{from:'2026-02-31 12:00'},{to:'yesterday'},{limit:11}])
    assert.throws(()=>bind({...exact,...fields}),{code:'INVALID_MAIN_SCHEMA'});
  const now=Date.now();
  t.mock.timers.enable({apis:['Date'],now:at+100000});
  archive.receive(msg(1,'来自 B',{userId:bob}));
  archive.receive(anchor);
  const query=()=>archive.withHistory(anchor,'ask',{name:'history_exact',args:{...exact,sender:shortId(bob,group)}},
    new AbortController().signal,async r=>r);
  assert.equal((await query()).items[0].text,'来自 B');
  t.mock.timers.tick(2*86400000);
  assert.equal((await query()).items.length,0);
  t.mock.timers.setTime(now);
  await ask({groupId:'qq:1:friend:F',explicit:true});
  assert.equal(calls.at(-1).tools,undefined);
});

test('history_exact anchors short clocks to the original question day, including after midnight',async t=>{
  const {archive,config}=setup(t);
  archive.receive(msg('past','past',{timestamp:at-86400000}));
  archive.receive(msg('today','today'));
  archive.receive(msg('late','late',{timestamp:at+60000}));
  const beforeMidnight=Date.parse('2026-12-01T23:59:59+08:00');
  t.mock.timers.enable({apis:['Date'],now:beforeMidnight});
  const anchor=msg('end','question',{timestamp:Date.now()});
  archive.receive(anchor);
  const choice={name:'history_exact',args:{from:'12:00',to:'12:01'}};
  const turn={historyEnabled:true,triggers:[anchor],kind:'direct'};
  const declared=mainTools.resolve(turn,config.tools,'m');
  assert.doesNotThrow(()=>declared.bind({name:choice.name,arguments:choice.args}));
  t.mock.timers.tick(2000);
  assert.equal(Date.now(),Date.parse('2026-12-02T00:00:01+08:00'));
  const items=await archive.withHistory(anchor,anchor.id,choice,AbortSignal.timeout(2000),async r=>r.items);
  assert.deepEqual(items.map(m=>m.text),['today']);
});

test('history_exact defaults to self and resolves quoted senders only through live same-room reply edges',async t=>{
  const {archive}=setup(t);
  const {from,to}=exact;
  archive.receive(msg(1,'alice'));
  archive.receive(msg(2,'bob',{userId:bob}));
  const anchor=msg('anchor','ask',{replyToId:'2'});
  archive.receive(anchor);
  const query=(sender,requester=anchor)=>archive.withHistory(requester,requester.id,
    {name:'history_exact',args:{from,to,sender}},AbortSignal.timeout(2000),async r=>r);
  assert.deepEqual((await query()).items.map(i=>i.text),['alice']);
  assert.deepEqual((await query('quoted')).items.map(i=>i.text),['bob']);
  assert.equal((await query('quoted',{...anchor,userId:bob})).status,'unknown_sender');
  archive.withdraw(group,'2');
  assert.equal((await query('quoted')).status,'unknown_sender');
  const plain=msg('other','[引用 bob]');
  archive.receive(plain);
  assert.equal((await query('quoted',plain)).status,'unknown_sender');
});

test('history_fuzzy retrieves beyond the active window, then the RAG model can only select actual candidates',async t=>{
  const {archive,calls,ask,sent}=setup(t,{
    choice:tool('history_fuzzy',{query:'团建定在哪儿',terms:['聚会','聚餐']}),
    rank:data=>({indexes:[data.items.findIndex(m=>m.text.includes('东门'))]}),
  });
  archive.receive(msg(1,'聚餐地点在东门'));
  archive.receive(msg(2,'前面'.repeat(200)+'聚会还没定'));
  archive.receive(msg(3,'聚会隐私记录'));archive.withdraw(group,'3');
  for(let i=4;i<355;i++)archive.receive(msg(i,'无关发言'+i));
  await ask();
  assert.deepEqual(calls.map(c=>c.role),['interest','main','rag','main']);
  assert.equal(calls[2].tools,undefined);
  assert.equal(calls[2].data.items.length,2);
  assert.ok(calls[2].data.items.some(i=>i.clipped && i.text.includes('聚会还没定')));
  assert.deepEqual(calls.at(-1).data.toolFeedback.data.items.map(i=>i.text),['聚餐地点在东门']);
  assert.equal(sent.length,2);
});

test('history tools respect group and model restrictions and do not run at schedule time',async t=>{
  const {calls,config,ask}=setup(t);
  config.tools.byGroup[group]={deny:['history_exact']};
  config.tools.byModel['deepseek/'+config.profiles.deepseek.main.model]={deny:['history_fuzzy']};
  await ask();
  assert.equal(calls.at(-1).tools,undefined);
  const turn={historyEnabled:true,fuzzyEnabled:true,triggers:[msg(1,'a')],scheduled:true,kind:'direct'};
  assert.equal(mainTools.resolve(turn,{...config.tools,byGroup:{}},'m').specs,undefined);
});

test('withdrawal invalidates a search during ranking before Main can use its evidence',async t=>{
  const start=Promise.withResolvers(),finish=Promise.withResolvers();
  const {archive,calls,ask,sent}=setup(t,{choice:tool('history_fuzzy',{query:'聚会'}),
    rank:async()=>{start.resolve();await finish.promise;return {indexes:[0]};}});
  archive.receive(msg('old','聚会的内容'));
  const work=ask();
  await start.promise;
  archive.withdraw(group,'old');
  finish.resolve();
  await work;
  assert.equal(calls.filter(c=>c.role==='main').length,1);
  assert.doesNotMatch(JSON.stringify(sent),/聚会的内容|查好了/);
});

test('an acknowledged profile lookup can request history without a second acknowledgement or tool loop',async t=>{
  const {config,archive,calls,sent,ask}=setup(t,{choice:tool('history_exact',exact),needRag:true,
    overrides:{profiles:{async get(){return 'profile';}}}});
  config.tools.disabled=[];
  archive.receive(msg(1,'当时的发言'));
  await ask();
  assert.deepEqual(calls.map(c=>c.role),['interest','main','main','main']);
  assert.equal(calls.at(-1).data.toolFeedback.data.items[0].text,'当时的发言');
  assert.equal(calls.at(-1).tools,undefined);
  assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  assert.equal(sent[1].segments[0].text,'查好了');
});

for (const name of ['history_exact','history_fuzzy','parse_share_card']) {
  test('deferred '+name+' keeps its original view when concurrent chat compacts the live timeline',
    {timeout:4000},async t=>{
    const {GateHistory}=await import('../../bin/harness/gate-history.js');
    const {messageSchema}=await import('../../bin/harness/contracts.js');
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const url='https://x.com/Example/status/12345';
    const history=new GateHistory('main');
    const args=name==='history_exact'?exact:name==='history_fuzzy'?{query:'星图'}:{url};
    const {config,archive,calls,sent,ask}=setup(t,{choice:tool(name,args),needRag:true,
      overrides:{
        mainHistories:new Map([[group,history]]),
        profiles:{async get(){entered.resolve();await release.promise;return 'profile';}},
        readCard:async()=>({site:'X',url,description:'分享内容'}),
      }});
    t.after(()=>release.resolve());
    config.tools.disabled=[];
    history.append(messageSchema.parse(msg('before','early context')));
    archive.receive(msg('early','星图资料'));
    const first=ask({text:'看看这里 '+url});
    await entered.promise;
    let later;
    for(let i=0;i<10;i++){
      later=messageSchema.parse(msg('later'+i,'future message '+i+'x'.repeat(512)));
      history.append(later);
    }
    history.prepare('system','direct',[later],2048,128);
    assert.ok(history.stats().compactions>0);
    release.resolve();
    await first;
    const turns=calls.filter(c=>c.role==='main');
    assert.equal(turns.length,3);
    assert.equal(turns[2].data.toolFeedback.name,name);
    assert.deepEqual(turns[0].data.messages.map(m=>m.id),['before','ask']);
    assert.deepEqual(turns[1].data.messages,turns[0].data.messages);
    assert.deepEqual(turns[2].data.messages,turns[0].data.messages);
    assert.doesNotMatch(turns[1].content+turns[2].content,/future message/);
    assert.deepEqual(sent.map(r=>r.sequence),[1,2]);
  });
}

test('periodic retention cleanup cancels an active history consumer only for the pruned group',async t=>{
  const {archive}=setup(t,{days:1});
  t.mock.timers.enable({apis:['Date'],now:at+1000});
  const other='qq:1:group:other';
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const signals=[];
  const work=[group,other].map((groupId,i)=>{
    archive.receive(msg(1,'early',{groupId,timestamp:at+i*5000}));
    const anchor=msg(2,'ask',{groupId,timestamp:at+10000});
    archive.receive(anchor);
    return archive.withHistory(anchor,anchor.id,{name:'history_exact',args:exact},new AbortController().signal,
      async (result,signal)=>{
        assert.equal(result.items.length,1);
        signals[i]=signal;
        if (signals.filter(Boolean).length===2)started.resolve();
        await release.promise;
        return 'ok';
      });
  });
  await started.promise;
  t.mock.timers.tick(86400000);
  archive.maintain();
  t.after(()=>archive.stopMaintenance());
  for (let i=0;i<100 && !signals[0].aborted;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(signals[0].aborted);
  assert.equal(signals[1].aborted,false);
  release.resolve();
  await assert.rejects(work[0],{name:'AbortError'});
  assert.equal(await work[1],'ok');
});

test('topic summaries use grounded, temporary, requester-only source references, with no raw IDs',async t=>{
  let choice=tool('topic_summary',{query:'露营'});
  const {archive,ask,sent,calls}=setup(t,{choice:()=>choice,rank:()=>({indexes:[0,1]}),
    answer:data=>{
      assert.equal(data.items.length,2);
      assert.doesNotMatch(JSON.stringify(data),/synthetic|secret|撤回|其他群/);
      return '已决定｜改到周日 [2]\n仍有分歧｜地点 [1][2]\n待确认｜虚构依据 [8]';
    }});
  archive.receive(msg('a','露营暂定周六，东门或南门'));
  archive.receive(msg('b','露营已经改到周日，地点未定',{userId:bob,timestamp:at+60000}));
  archive.receive(msg('c','露营撤回'));
  archive.withdraw(group,'c');
  archive.receive(msg('d','露营其他群',{groupId:'qq:1:group:other'}));
  archive.receive(msg('e','露营 api_key=secret-test-value'));
  await ask();
  assert.deepEqual(calls.map(c=>c.role),['interest','main','rag','main']);
  assert.equal(sent.length,2);
  const reply=sent.at(-1).segments[0].text;
  assert.match(reply,/已决定.*改到周日/);
  assert.match(reply,/仍有分歧.*地点/);
  assert.doesNotMatch(reply,/虚构依据/);
  const source=reply.match(/T[a-f0-9]{8}-2/)[0];
  assert.equal(archive.topicSources.lookup(msg('z','',{userId:bob}),source),undefined);
  assert.equal(archive.topicSources.lookup(msg('z','',{groupId:'qq:1:group:other'}),source),undefined);
  choice=tool('topic_summary',{source});
  await ask({id:'follow',text:'这个编号的原话是什么？'+source});
  assert.match(sent.at(-1).segments[0].text,/露营已经改到周日/);
  archive.withdraw(group,'b');
  await ask({id:'recheck',text:'再核对'+source});
  assert.match(sent.at(-1).segments[0].text,/失效/);
  const first=source.replace('-2','-1');
  assert.match(archive.topicSources.lookup(msg('z',''),first),/暂定周六/);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+31*60000});
  assert.equal(archive.topicSources.lookup(msg('z',''),first),undefined);
});

test('a fabricated or ungrounded topic summary is never delivered as a decision',async t=>{
  const {archive,ask,sent}=setup(t,{choice:tool('topic_summary',{query:'活动'}),
    answer:()=> '已决定｜改到明天 [7]\n未经证实的内容'});
  archive.receive(msg('old','活动还在讨论'));
  await ask();
  assert.match(sent.at(-1).segments[0].text,/依据/);
  assert.doesNotMatch(sent.at(-1).segments[0].text,/改到明天|未经证实/);
});

test('topic summary is never offered against a denied search or an out-of-group request',async t=>{
  const {config,ask,calls}=setup(t);
  config.tools.disabled.push('history_fuzzy');
  await ask();
  const offered=()=>calls.filter(c=>c.role==='main').at(-1).tools?.some(tool=>tool.name==='topic_summary')??false;
  assert.equal(offered(),false);
  config.tools.disabled.pop();
  await ask({id:'dm',groupId:'qq:1:friend:private',explicit:true});
  assert.equal(calls.filter(c=>c.role==='main').length,2);
  assert.equal(offered(),false);
});

test('recap is limited to the requested interval, current group and visible messages',async t=>{
  const {ask,archive,calls,sent}=setup(t,{choice:tool('group_recap',{from:exact.from,to:exact.to}),
    answer:()=> '话题｜版本发布 [2]\n话题｜周末出游 [1]\n话题｜虚构 [9]'});
  archive.receive(msg('old','过早',{timestamp:at-1}));
  archive.receive(msg('one','准备出游'));
  archive.receive(msg('two','版本发布',{userId:bob,timestamp:at+60000}));
  archive.receive(msg('removed','已撤回'));
  archive.withdraw(group,'removed');
  archive.receive(msg('other','别的群',{groupId:'qq:1:group:H'}));
  archive.receive(msg('late','过晚',{timestamp:at+300000}));
  await ask();
  assert.deepEqual(calls.at(-1).data.toolFeedback.data.items.map(i=>i.text),['准备出游','版本发布']);
  assert.match(sent.at(-1).segments[0].text,/周末出游[\s\S]*版本发布/);
  assert.doesNotMatch(sent.at(-1).segments[0].text,/虚构/);
  assert.equal(calls.at(-1).tools,undefined);
});

test('a valid citation to a pending proposal cannot turn it into a confirmed decision',async t=>{
  const {archive,ask,sent}=setup(t,{choice:tool('topic_summary',{query:'露营'}),
    answer:()=> '已决定｜露营定在周五 [1]'});
  archive.receive(msg('old','露营时间待讨论，尚未确定'));
  await ask();
  const raw=sent.at(-1).segments[0].text;
  assert.match(raw,/待确认.*露营时间待讨论/);
  assert.doesNotMatch(raw,/已决定|周五/);
});
