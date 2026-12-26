import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../bin/harness/config.js';
import { configSchema, messageSchema } from '../../bin/harness/contracts.js';
import { GateHistory } from '../../bin/harness/gate-history.js';
import { Harness } from '../../bin/harness/harness.js';
import { InMemoryMessages } from '../../bin/harness/services.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { requestSchema } from '../../bin/bridge/protocol.js';
import { gate } from './role-fixtures.mjs';

const config = { ...loadConfig(new URL('../../config/harness.json',import.meta.url)), maxBatch: 25 };
const msg = (groupId,id,text) => messageSchema.parse({groupId,id:String(id),text,userId:'u',timestamp:1});
const system = '门控规则'.repeat(25);
const budget = config.gateContextTokens;
const output = config.profiles.deepseek.interest.maxTokens;
const prepare = (h, rows, size = budget) => h.prepare(system,'batch',rows,size,output);
function wire(request) {
  return {id:'frame',method:'complete',params:{...config.profiles.deepseek.interest,
    system, messages:[{role:'user',content:request.content}]}};
}

test('gate history grows beyond the raw message ring, keeps stable prefixes and separates groups and DMs',async()=>{
  const requests = [];
  const provider = {async complete({role,content,system}) {
    assert.equal(role,'interest');
    requests.push({data:JSON.parse(content),content,system});
    return {...gate(false,'普通闲聊'),usage:{input:100,cacheRead:30,output:10}};
  }};
  const bot = new Harness(config, {messages:new InMemoryMessages(256),
    models:new ModelRouter(config,'deepseek',{deepseek:provider}),
    output:{send:()=>assert.fail('no delivery')}});
  for(let i=0;i<300;i++) {
    bot.receive(msg('qq:1:group:G',i,'alpha '+i));
    // Exercise successive prefixes, not a synchronous backlog of waiting batches.
    if ((i+1)%25===0) await bot.scheduler.idle();
  }
  bot.receive(msg('qq:2:group:G',0,'beta'));
  await bot.flush();
  assert.equal(bot.messages.get('qq:1:group:G','0'),undefined);
  const a=requests.filter(r=>r.content.includes('alpha'));
  assert.equal(a.length,12);
  assert.equal(a.at(-1).data.messages.length,300);
  assert.equal(a.at(-1).data.triggerIds.length,25);
  assert.equal(a.at(-1).data.messages[0].text,'alpha 0');
  for(let i=1;i<a.length;i++) {
    assert.equal(a[i].system,a[0].system);
    assert.ok(a[i].content.startsWith(a[i-1].content.split('],"kind":')[0]));
    assert.ok(!a[i].content.includes('beta'));
  }
  assert.deepEqual(requests.at(-1).data.messages.map(m=>m.text),['beta']);
  bot.receive({...msg('qq:1:group:G',300,'direct'),mentionedBot:true});
  await bot.flush();
  const last=requests.at(-1).data;
  assert.equal(last.messages.length,301);
  assert.deepEqual(last.triggerIds,['300']);
  assert.equal(last.kind,'direct');
  // A quoted private question still takes the full gate path.
  bot.receive({...msg('qq:1:friend:G',0,'private'),explicit:true,unresolvedQuote:true});
  await bot.flush();
  assert.equal(requests.at(-1).data.messages,undefined);
  assert.equal(requests.at(-1).data.recent.length,0);
  assert.equal(bot.gateHistories.size,2);
});

test('256k includes system, unreported input and output headroom, evicting old records without dropping triggers',()=>{
  assert.equal(budget,256000);
  assert.throws(()=>configSchema.parse({...config,gateContextTokens:256001}));
  const h=new GateHistory();
  for(let i=0;i<32;i++){
    const item=msg('g',i,'咖啡😄'.repeat(1000));
    h.append(item);
    const request=prepare(h,[item]);
    const data=JSON.parse(request.content);
    assert.ok(Buffer.byteLength(system+request.content)+output<=budget);
    assert.deepEqual(data.triggerIds,[String(i)]);
    assert.equal(data.messages.at(-1).text,item.text);
    request.record(undefined);
  }
  assert.ok(h.stats().compactions>0);
  assert.ok(h.stats().messages<32);
  assert.equal(h.stats().inputTokens,undefined);
});

test('warm budget uses reported total input including cache hits, not a fixed bytes or characters window',()=>{
  const h=new GateHistory();
  let longest=0;
  for(let i=0;i<30;i++){
    const item=msg('g',i,'word '.repeat(1000));
    h.append(item);
    const request=prepare(h,[item],32768);
    // Fixture tokenizer: four bytes per token. Drive the estimate through one rotation.
    const tokens=Math.ceil(Buffer.byteLength(system+request.content)/4);
    assert.ok(tokens+output<=32768);
    request.record({ input:50,cacheRead:tokens-52,cacheWrite:2,output:10 });
    assert.equal(h.stats().inputTokens,tokens);
    longest=Math.max(longest,request.content.length);
    assert.ok(Buffer.byteLength(JSON.stringify(wire(request)))<=1024*1024);
    requestSchema.parse(wire(request));
  }
  assert.ok(longest>65536);
  assert.ok(h.stats().compactions>0);
});

test('oversize batches retain every reference as valid JSON and recover on subsequent requests',()=>{
  const h=new GateHistory();
  const items=Array.from({length:25},(_,i)=>msg('g',i,('😄\n"').repeat(21000)));
  for (const m of items) h.append(m);
  const current=prepare(h,items);
  assert.ok(Buffer.byteLength(system+current.content)+output<=budget);
  assert.ok(Buffer.byteLength(JSON.stringify(wire(current)))<1024*1024);
  const parsed=JSON.parse(current.content);
  assert.deepEqual(parsed.messages.map(m=>m.id),parsed.triggerIds);
  assert.equal(parsed.messages.length,25);
  assert.ok(parsed.messages.every(m=>m.text.isWellFormed() && m.text.length>0));
  const next=msg('g',26,'next');
  h.append(next);
  assert.deepEqual(JSON.parse(prepare(h,[next]).content).triggerIds,['26']);
});

test('a late image refresh updates the original row without opening a new gate or clearing chat',()=>{
  const h=new GateHistory(),session=h.cacheSessionId;
  const photo={...msg('a',1,'photo'),attachments:[{kind:'image',id:'img'}]};
  const direct=msg('a',2,'higher priority');
  h.append(photo);h.append(direct);
  prepare(h,[direct]).record({input:1500,cacheRead:1280,output:10});
  photo.attachments[0].description='blue hat';
  h.refresh(photo);
  const next=msg('a',3,'next');
  h.append(next);
  assert.equal(h.stats().messages,2);
  assert.equal(h.stats().retained,3);
  const {messages}=JSON.parse(prepare(h,[next]).content);
  assert.deepEqual(messages.map(m=>m.text),['photo','higher priority','next']);
  assert.equal(messages[0].attachments[0].description,'blue hat');
  assert.equal(h.cacheSessionId,session);
  assert.equal(h.stats().compactions,0);
});

test('a late batch keeps its arrival cutoff even after measurement for a later @ request',()=>{
  const h=new GateHistory();
  const a=msg('g',1,'past'),b=msg('g',2,'future');
  h.append(a);
  h.append(b);
  const fast=prepare(h,[b]);
  fast.record({input:400,output:1});
  const late=prepare(h,[a]);
  assert.doesNotMatch(late.content,/future/);
  late.record({input:350,output:1});
  const c=msg('g',3,'new');
  h.append(c);
  assert.deepEqual(JSON.parse(prepare(h,[c]).content).messages.map(m=>m.text),['past','future','new']);
});

test('256k pressure includes cache hits, consolidates only the older prefix and preserves a stable post-compact prefix',()=>{
  const history = new GateHistory();
  for (let i=1; i<=4; i++) history.append(msg('a',i,'earlier '+i));
  const fifth = msg('a',5,'recent');
  history.append(fifth);
  const prior = prepare(history,[fifth]);
  prior.record({input:200,cacheRead:229999,cacheWrite:50,output:16});
  const next = msg('a',6,'trigger only');
  history.append(next);
  const later = msg('a',7,'later');
  history.append(later);
  const plan = prepare(history,[next]);
  assert.ok(plan.compaction);
  assert.match(plan.compaction.source,/earlier 1/);
  assert.doesNotMatch(plan.compaction.source,/trigger only|later/);
  const content = plan.compaction.refine('old topic');
  const current = JSON.parse(content);
  assert.equal(current.historySummary.text,'old topic');
  assert.equal(current.historySummary.covered+current.messages.length,6);
  assert.equal(current.messages.at(-2).id,'5');
  assert.equal(current.messages.at(-1).text,'trigger only');
  assert.deepEqual(current.triggerIds,['6']);
  assert.ok(!content.includes('later'));
  plan.record({input:350,output:16});
  const after = prepare(history,[later]);
  assert.equal(after.compaction,undefined);
  assert.ok(after.content.startsWith(content.split('],"kind":')[0]));
  assert.equal(history.stats().refined,1);
  assert.equal(history.stats().compactions,1);
});

test('after a priority @ compacts, a delayed older batch never sees future messages or the newer summary',()=>{
  const history = new GateHistory();
  const past=[msg('a',1,'old-one'),msg('a',2,'old-two')];
  past.forEach(m=>history.append(m));
  for(let i=3;i<20;i++)history.append(msg('a',i,'future '.repeat(80)));
  const direct=msg('a',20,'new direct');
  history.append(direct);
  const fast = history.prepare(system,'direct',[direct],4096,output);
  const lead = JSON.parse(fast.compaction.refine('future-only summary'));
  assert.ok(lead.historySummary.covered>2);
  const delayed=prepare(history,past,4096);
  assert.doesNotMatch(delayed.content,/future|new direct/);
  assert.deepEqual(JSON.parse(delayed.content).triggerIds,['1','2']);
  assert.equal(history.stats().compactions,1);
  const next=msg('a',21,'next');
  history.append(next);
  assert.match(prepare(history,[next],4096).content,/future-only summary/);
});

test('consecutive rotations combine the previous digest without re-triggering quoted or self messages',()=>{
  const h = new GateHistory();
  const a=msg('a','a','old-interest');
  a.embedded=[{path:'1',kind:'quote',text:'do-not-carry'}];
  h.append(a);
  h.append({...msg('a','self','self-notes'),isSelf:true});
  let n=0;
  for(let i=0;i<28;i++){
    const current=msg('a',i,'条目'+i+'相机'.repeat(105));
    h.append(current);
    const plan=prepare(h,[current],4096);
    const summary=plan.compaction;
    if(!summary)continue;
    const request=JSON.parse(summary.source);
    if (!n) assert.match(request.excerpts,/old-interest/);
    else assert.equal(request.previous,'summary '+n);
    assert.doesNotMatch(summary.source,/do-not-carry/);
    if (!n) assert.match(request.excerpts,/机器人 self-notes/);
    const data=JSON.parse(summary.refine('summary '+ ++n));
    assert.equal(data.historySummary.covered+data.messages.length,i+3);
    assert.deepEqual(data.triggerIds,[String(i)]);
    assert.equal(data.messages.at(-1).text,current.text);
  }
  assert.ok(n>2);
  assert.equal(h.stats().compactions,n);
});

test('compaction is metered independently and failure falls back to local extracts in the same gate',async()=>{
  const {UsageMeter}=await import('../../bin/harness/usage.js');
  const meter=new UsageMeter();
  let fail=true;
  const calls=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{
    async complete(req) {
      calls.push([req.role,JSON.parse(req.content),req.cacheSessionId]);
      if(req.role==='compact') {
        if(fail)throw new Error('test timeout');
        return {text:'prior notes',usage:{input:240,cacheRead:40,output:20}};
      }
      return {...gate(false),usage:{input:80,cacheRead:232000,output:10}};
    }
  }},e=>meter.record(e));
  const h=new GateHistory(), signal=new AbortController().signal;
  const turn=async(id,text)=>{
    const current=msg('a',id,text); h.append(current);
    await models.ask('interest',{kind:'batch',triggers:[current],gateHistory:h},signal,'0123456789ab');
  };
  await turn(1,'previous coffee');
  await turn(2,'quiet');
  assert.match(calls.at(-1)[1].historySummary.text,/previous coffee/);
  fail=false;
  await turn(3,'hello');
  assert.deepEqual(calls.map(([role])=>role),['interest','compact','interest','compact','interest']);
  assert.ok(calls[1][2] && calls[1][2]===calls[3][2] && calls[1][2]!==calls[0][2]);
  assert.match(calls[3][1].previous,/previous coffee/);
  assert.equal(calls[4][1].historySummary.text,'prior notes');
  const row=meter.snapshot().session.rows.find(r=>r.role==='compact');
  assert.deepEqual([row.calls,row.failed,row.missing,row.totalTokens],[2,1,1,300]);
  assert.equal(h.stats().refined,1);
});

test('wire-pressure compaction keeps pending sources and a local digest even when no provider has run',()=>{
  const h=new GateHistory();
  const oldest=msg('a','old','earliest');
  h.append(oldest);
  for(let i=1;i<=48;i++)h.append(msg('a',i,'z'.repeat(99000)));
  assert.ok(h.stats().summarized>0);
  assert.equal(JSON.parse(prepare(h,[oldest]).content).messages[0].text,'earliest');
  const last=msg('a','end','latest');
  h.append(last);
  const p=prepare(h,[last]);
  const data=JSON.parse(p.content);
  assert.ok(data.historySummary.text.length);
  assert.equal(data.historySummary.covered+data.messages.length,50);
  assert.deepEqual(data.triggerIds,['end']);
  assert.ok(Buffer.byteLength(p.content+system)+output<=budget);
});

test('cancelling a running summary preserves the local digest and prevents the gate call',async()=>{
  const started=Promise.withResolvers();
  const history=new GateHistory(), stop=new AbortController();
  const calls=[];
  const models=new ModelRouter({...config,persona:'喜欢聊天。',gateContextTokens:4096},'deepseek',{deepseek:{
    async complete(request) {
      calls.push(request.role);
      if(request.role==='compact') {
        started.resolve();
        return new Promise((_,reject)=>request.signal.addEventListener('abort',()=>reject(request.signal.reason),{once:true}));
      }
      return gate(false);
    }
  }});
  history.append(msg('a',1,'initial topic '+'a'.repeat(4000)));
  const latest=msg('a',2,'new');
  history.append(latest);
  const work=models.ask('interest',{kind:'batch',triggers:[latest],gateHistory:history},stop.signal);
  await started.promise;
  stop.abort();
  await assert.rejects(work,{name:'AbortError'});
  assert.deepEqual(calls,['compact']);
  const next=msg('a',3,'after');
  history.append(next);
  const data=JSON.parse(prepare(history,[next],4096).content);
  assert.match(data.historySummary.text,/initial topic/);
  assert.deepEqual(data.triggerIds,['3']);
  assert.equal(history.stats().refined,0);
});

test('measured prefixes can grow beyond the old 1 MiB wire cap within a 256k budget',()=>{
  const history=new GateHistory();
  let size=0;
  for(let i=0;i<110;i++) {
    const input=msg('a',i,' word'.repeat(1950));
    history.append(input);
    const plan=prepare(history,[input]);
    const body=JSON.stringify(wire(plan));
    size=Buffer.byteLength(body);
    plan.record({input:100,cacheRead:1950*(i+1),output:12});
    assert.equal(plan.compaction,undefined);
    if(i===109) requestSchema.parse(JSON.parse(body));
  }
  assert.ok(size>1024*1024);
  const next=msg('a',110,'new '+'word'.repeat(4500));
  history.append(next);
  const plan=prepare(history,[next]);
  assert.ok(plan.compaction);
  assert.ok(Buffer.byteLength(plan.compaction.source)<18000);
  assert.equal(history.stats().compactions,1);
});

test('clipping and compaction preserve labelled outer image evidence without quoted media or links',()=>{
  const h=new GateHistory();
  const first=msg('a','first','看这个');
  first.attachments=[
    {id:'quote',kind:'image',quoted:true,description:'引用不应保留'},
    {id:'outer',kind:'image/png',description:'戴蓝帽的小猫'},
    {id:'forward',kind:'image',path:'1.2',description:'转发不应保留'},
  ];
  first.embedded=[{path:'1',kind:'forward',text:'不应保留'.repeat(2200)}];
  h.append(first);
  const clipped=JSON.parse(prepare(h,[first],4096).content).messages[0];
  assert.equal(clipped.attachments[0].description,'戴蓝帽的小猫');
  assert.equal(clipped.clipped,true);
  const link=msg('a','link','〔图片〕');
  link.attachments=[{id:'a',kind:'image',description:'https://example.org/image?rkey=private'}];
  h.append(link);
  const next=msg('a','new','继续聊');
  h.append(next);
  const plan=prepare(h,[next],4096);
  const info=JSON.parse(plan.content).historySummary;
  assert.match(info.text,/〔图像摘要〕戴蓝帽的小猫/);
  assert.doesNotMatch(plan.compaction.source,/不应保留|private|rkey=/);
});

test('restoring an older timeline scrubs credentials from nested text, summaries and media fallback',async()=>{
  const {GateHistory}=await import('../../bin/harness/gate-history.js');
  const history=new GateHistory('main');
  const secret='Bearer '+'z'.repeat(28);
  const saved=history.snapshot();
  saved.rows=[JSON.stringify({id:'old',userId:'member',text:secret,senderName:secret,
    embedded:[{path:'1',kind:'quote',text:secret}],attachments:[{kind:'image',description:secret}]})];
  saved.summary={covered:2,text:secret,media:{until:Date.now()+30000,fallback:secret}};
  const restored=new GateHistory('main',saved).snapshot();
  assert.doesNotMatch(JSON.stringify(restored),/zzzz/);
  assert.match(restored.summary.text,/凭据已移除/);
  assert.equal(JSON.parse(restored.rows[0]).id,'old');
  assert.equal(restored.session,saved.session);
});
