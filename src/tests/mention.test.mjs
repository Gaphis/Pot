import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {MentionAgent,mentionContextTokens} from '../../bin/harness/mention.js';
import {ModelContexts} from '../../bin/admin/model-contexts.js';
import {UsageMeter} from '../../bin/harness/usage.js';

const cfg={ ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const group='qq:123:group:local';
const other='qq:123:group:other';
const question=(id,text,extra={})=>({id,groupId:group,userId:'alice',text,mentionedBot:true,...extra});
const chat=(id,text,extra={})=>question(id,text,{mentionedBot:false,...extra});
const mainTarget={provider:'openai-codex',model:'primary',ready:true,reasoning:'none',images:true,search:false};
const specialist={...mainTarget,model:'analyst',reasoning:'low'};
const json=payload=>({text:JSON.stringify(payload)});
function setup({analysis,store,selection=specialist,permission=()=>true,directWindowMs=0}={}){
  const sent=[],requests=[],reports=[],meter=new UsageMeter();
  const models=new ModelRouter(cfg,'deepseek',{'openai-codex':{async complete(r,target){
    const data=JSON.parse(r.content);
    requests.push({role:r.role,data,id:r.cacheSessionId,target,signal:r.signal,system:r.system});
    if(r.role==='interest')return json({reply:data.kind==='direct',needRag:false,context:{mention:true}});
    if(r.role==='mention'){
      if(data.excerpts)return {text:'旧主题摘要'};
      return analysis?analysis(data,r):json({summary:'提问者在问周末聚会时间',sourceIds:data.recentIds.slice(-1)});
    }
    return json({text:'回复 '+data.triggerIds.at(-1)});
  }}},e=>meter.record(e),{...mainTarget,agents:{mention:selection}});
  const mentions=new MentionAgent(models,cfg,store?g=>store.open(g,'mention'):undefined,(...args)=>reports.push(args));
  const host=new Harness({...cfg,directWindowMs},{models,mentions,gateOnly:g=>permission(g)?undefined:'read-only',
    openHistory:store?.open.bind(store),output:{async send(reply){sent.push(reply);}}});
  return {host,mentions,requests,sent,reports,meter,models};
}

test('the gate requests asynchronous analysis of an ordered prefix, only Main sees the result',
  {timeout:3000},async()=>{
  const hold=Promise.withResolvers(),started=Promise.withResolvers();
  const {host,requests,sent,meter}=setup({analysis:async data=>{
    started.resolve();
    await hold.promise;
    return json({summary:'前面说的是周六的聚会',sourceIds:[data.recentIds[0]]});
  }});
  host.receive(chat('1','周末聚会周六下午三点'));
  host.receive(chat('2','不相关的消息',{userId:'bob'}));
  host.receive(chat('3','另一个群',{groupId:other}));
  await host.flush();
  host.receive(question('ask','那是什么时候？',{replyToId:'1'}));
  await started.promise;
  await host.scheduler.idle();
  assert.ok(requests.some(r=>r.role==='interest'&&r.data.triggerIds[0]==='ask'));
  assert.equal(sent.length,0);
  host.receive(chat('later','新的问题',{explicit:true}));
  await host.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.replyToId),['later']);
  hold.resolve();
  await host.flush();
  assert.deepEqual(sent.map(r=>r.replyToId),['later','ask']);
  assert.ok(sent.every(r=>r.sequence===undefined));
  const check=requests.find(r=>r.role==='mention');
  assert.equal(check.target.model,'analyst');
  assert.equal(check.target.reasoning,'low');
  assert.deepEqual(check.data.recentIds,['1','2']);
  assert.deepEqual(check.data.messages.map(m=>m.id),['1','2','ask']);
  assert.equal(check.data.messages.at(-1).replyToId,'1');
  assert.ok(!check.system.includes(cfg.persona));
  const main=requests.at(-1);
  assert.equal(main.role,'main');
  assert.notEqual(check.id,main.id);
  assert.equal(main.data.mention.summary,'前面说的是周六的聚会');
  assert.doesNotMatch(JSON.stringify(main.data),/新的问题|周六下午三点|另一个群|不相关的消息/);
  assert.equal(meter.snapshot().session.mention.calls,1);
  host.receive(chat('end','后续',{explicit:true}));
  await host.flush();
  assert.doesNotMatch(JSON.stringify(requests.at(-1).data),/前面说的是周六的聚会/);
});

test('reusable per-group analysis sessions persist encrypted, exclude future messages and are forgotten on revocation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-mention-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new ModelContexts(dir,7);
  const a=setup({store});
  a.host.receive(chat('1','这周去哪'));
  a.host.receive(question('2','怎么看？'));
  a.host.receive(chat('3','后来才说'));
  await a.host.flush();
  a.host.receive(question('4','具体呢？'));
  a.host.receive(chat('9','另一个房间',{groupId:other}));
  a.host.receive(question('10','另一个问题',{groupId:other}));
  await a.host.flush();
  const analyses=a.requests.filter(r=>r.role==='mention');
  assert.deepEqual(analyses[0].data.messages.map(m=>m.id),['1','2']);
  const second=analyses.find(r=>r.data.triggerIds[0]==='4');
  assert.equal(second.id,analyses[0].id);
  const reply=second.data.messages.find(m=>m.isSelf);
  assert.equal(reply.text,'回复 2');
  assert.equal(reply.replyToId,'2');
  assert.deepEqual(second.data.recentIds,['1','2','3',reply.id]);
  assert.notEqual(analyses.find(r=>r.data.triggerIds[0]==='10').id,second.id);
  await store.flush();
  const restored=new ModelContexts(dir,7);
  const b=setup({store:restored});
  b.host.receive(question('5','说到哪里了？'));
  await b.host.flush();
  const after=b.requests.find(r=>r.role==='mention');
  assert.equal(after.id,second.id);
  const answer=after.data.messages.at(-2);
  assert.equal(answer.isSelf,true);
  assert.equal(answer.text,'回复 4');
  assert.deepEqual(after.data.recentIds,['1','2','3',reply.id,'4',answer.id]);
  restored.forget(group);
  await restored.flush();
  const clean=new ModelContexts(dir,7).open(group,'mention');
  assert.notEqual(clean.cacheSessionId,after.id);
  assert.equal(clean.stats().retained,0);
});

test('invalid, fabricated, unavailable or failed analysis falls back to the bounded original text exactly once',async()=>{
  for(const settings of [
    {analysis:async()=>{throw Error('model private data');}},
    {analysis:async()=>({text:'malformed output'})},
    {analysis:async()=>json({summary:'invented fact',sourceIds:['future']})},
    {selection:{...specialist,ready:false}},
  ]){
    const {host,sent,requests}=setup(settings);
    for(let n=0;n<12;n++)host.receive(chat(String(n),'先前说的 '+n));
    await host.flush();
    host.receive(question('ask','这件事呢'));
    await host.flush();
    const main=requests.find(r=>r.role==='main');
    assert.equal(main.data.mention.mode,'fallback');
    assert.equal(main.data.mention.messages.length,10);
    assert.equal(main.data.mention.messages[0].text,'先前说的 2');
    assert.equal(main.data.mention.messages.at(-1).text,'先前说的 11');
    assert.doesNotMatch(JSON.stringify(main.data),/invented|private data|malformed/);
    assert.equal(sent.length,1);
    assert.equal(requests.filter(r=>r.role==='mention').length,settings.selection?0:1);
  }
});

test('no analysis on commands, DMs, duplicate events or read-only rooms, no response after cancellation',
  {timeout:3000},async()=>{
  let permitted=false;
  const {host,sent,requests}=setup({permission:()=>permitted,
    analysis:(_data,r)=>new Promise((_,reject)=>r.signal.addEventListener('abort',()=>reject(r.signal.reason)))});
  host.receive(chat('1','群里聊过的话'));
  host.receive(question('read','只读'));
  await host.flush();
  permitted=true;
  host.receive(question('cmd','/status'));
  host.receive(question('dm','私聊',{groupId:'qq:123:friend:a',explicit:true}));
  await host.flush();
  assert.equal(requests.some(r=>r.role==='mention'),false);
  const before=sent.length;
  host.receive(question('new','没说完的事情'));
  assert.equal(host.receive(question('new','重复')).status,'duplicate');
  await tick();
  await host.scheduler.idle();
  permitted=false;
  host.cancelGroups(g=>g===group);
  await host.flush();
  const checks=requests.filter(r=>r.role==='mention');
  assert.equal(checks.length,1);
  assert.equal(checks[0].signal.aborted,true);
  assert.doesNotMatch(JSON.stringify(checks[0].data),/私聊|\/status|重复/);
  assert.equal(sent.length,before);
});

test('the independent 256K timeline compacts before the cap, retains a recent suffix and uses the assigned model',async()=>{
  const {mentions,requests,models}=setup();
  const {GateHistory}=await import('../../bin/harness/gate-history.js');
  const {messageSchema}=await import('../../bin/harness/contracts.js');
  const gate=new GateHistory('interest');
  for(let i=0;i<250;i++)mentions.observe(messageSchema.parse(chat(String(i),'旧'.repeat(340))),gate);
  const last=messageSchema.parse(question('new','延续一下'));
  mentions.observe(last,gate);
  const history=mentions.histories.get(group);
  const ids=history.preceding(last,10).map(m=>m.id);
  const result=await models.extractMention(history,last,ids,new AbortController().signal);
  assert.equal(mentionContextTokens,256000);
  assert.equal(result.mode,'analyzed');
  assert.equal(history.stats().compactions,1);
  assert.equal(history.stats().refined,1);
  assert.ok(requests.every(r=>r.role==='mention' && r.target.model==='analyst'));
  assert.equal(requests[0].id,history.compactSessionId);
  assert.equal(requests[1].id,history.cacheSessionId);
  assert.equal(requests[1].data.historySummary.text,'旧主题摘要');
  assert.deepEqual(requests[1].data.messages.slice(-11,-1).map(m=>m.id),ids);
  assert.ok(Buffer.byteLength(JSON.stringify(requests[1].data))<mentionContextTokens);
});

test('an overtaken @ keeps the earlier main summary and prefix without reordering or reading later turns',async()=>{
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const {host,requests}=setup({analysis:async data=>{
    started.resolve();
    await release.promise;
    return json({summary:'追问',sourceIds:data.recentIds.slice(-1)});
  }});
  host.receive(chat('first','原问题',{explicit:true}));
  await host.flush();
  const main=host.mainHistories.get(group);
  main.summary={covered:5,text:'原先的讨论'};
  host.receive(question('ask','为什么'));
  await started.promise;
  await host.scheduler.idle();
  host.receive(chat('next','插队的问题',{explicit:true}));
  await host.scheduler.idle();
  release.resolve();
  await host.flush();
  const delayed=requests.find(r=>r.role==='main' && r.data.triggerIds[0]==='ask');
  assert.notEqual(delayed.id,main.cacheSessionId);
  const view=delayed.data;
  assert.deepEqual(view.messages.map(m=>m.text),['原问题','回复 first','为什么']);
  assert.equal(view.historySummary.text,'原先的讨论');
  assert.deepEqual(main.snapshot().rows.map(row=>JSON.parse(row).text),
    ['原问题','回复 first','为什么','插队的问题','回复 next','回复 ask']);
});

test('a delayed mention reuses the persisted Main session when the admitted prefix is unchanged',
  {timeout:4000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pot-mention-resume-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new ModelContexts(dir,7);
  const first=setup({store});
  first.host.receive(chat('start','原话',{explicit:true}));
  await first.host.flush();
  const id=first.requests.find(r=>r.role==='main').id;
  await store.flush();
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const reopened=new ModelContexts(dir,7);
  const second=setup({store:reopened,analysis:async data=>{
    started.resolve();
    await release.promise;
    return json({summary:'追问',sourceIds:data.recentIds.slice(-1)});
  }});
  second.host.receive(question('next','然后呢'));
  await started.promise;
  await second.host.scheduler.idle();
  assert.ok(!second.requests.some(r=>r.role==='main'));
  release.resolve();
  await second.host.flush();
  const main=second.requests.find(r=>r.role==='main');
  assert.equal(main.id,id);
  assert.deepEqual(main.data.messages.map(m=>m.text),['原话','回复 start','然后呢']);
  await reopened.flush();
});

test('mention analysis receives the complete merged question separately from earlier evidence', async()=>{
  const {host,requests}=setup({directWindowMs:3000});
  host.receive(chat('background','周六下午三点聚会'));
  await host.flush();
  host.receive(question('start','刚才说的是'));
  host.receive(chat('end','几点来着？'));
  await host.flush();
  const analysis=requests.find(r=>r.role==='mention');
  assert.deepEqual(analysis.data.triggerIds,['start','end']);
  assert.deepEqual(analysis.data.recentIds,['background']);
  assert.deepEqual(requests.find(r=>r.role==='main').data.triggerIds,['start','end']);
});
