import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {GateHistory} from '../../bin/harness/gate-history.js';
import {messageSchema} from '../../bin/harness/contracts.js';
const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
const message=(id,text,groupId='room')=>({id:String(id),text,groupId,userId:'speaker'});
function start(t,fail=false){
  const calls=[],sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    calls.push({role:req.role,data,content:req.content,session:req.cacheSessionId});
    if(req.role==='interest'){
      const focus=(data.triggerIds??data.triggers.map(m=>m.id)).map((id,i)=>id.startsWith('skip')?-1:i).filter(i=>i>=0);
      return {text:JSON.stringify({reply:!!focus.length,needRag:false,interestScore:9,focus})};
    }
    if(req.role==='mainCompact')return {text:'summary of admitted turns'};
    const text='response-'+data.triggerIds.at(-1);
    return {text:JSON.stringify({text}),usage:{input:100,cacheRead:t?231000:20,output:10}};
  }}});
  const bot=new Harness(config,{models,profiles:{get:async()=> 'ephemeral-profile'},
    output:{async send(r){if(fail && !sent.length){fail=false;throw Error('send failed');}sent.push(r);}}});
  return {calls,sent,bot};
}

test('Main is a stable admitted-only timeline, separate for groups and for private conversations',async()=>{
  assert.equal(config.mainContextTokens,256000);
  const {calls,sent,bot}=start(false);
  bot.receive(message('skip1','unrelated'));
  await bot.flush();
  bot.receive(message(2,'first'));
  bot.receive(message('skip3','batch noise'));
  await bot.flush();
  bot.receive(message(4,'other group','group-B'));
  await bot.flush();
  bot.receive(message(5,'private question','qq:1:friend:F'));
  await bot.flush();
  bot.receive(message(6,'follow-up'));
  await bot.flush();
  const mains=calls.filter(r=>r.role==='main');
  assert.equal(mains.length,4);
  assert.deepEqual(sent.map(x=>x.replyToId),['2','4','5','6']);
  assert.deepEqual(mains[3].data.messages.map(m=>m.text),['first','response-2','follow-up']);
  assert.equal(mains[3].data.messages[1].isSelf,true);
  assert.ok(mains[3].content.startsWith(mains[0].content.split('],"kind":')[0]));
  assert.equal(mains[3].data.profile,'ephemeral-profile');
  assert.equal(mains[3].content.split('ephemeral-profile').length,2);
  assert.doesNotMatch(mains[3].content,/unrelated|batch noise|other group|private question/);
  const gates=calls.filter(c=>c.role==='interest');
  assert.ok(gates.slice(0,-1).every(c=>!c.content.includes('response-')));
  const last=gates.at(-1).data;
  assert.deepEqual(last.messages.map(m=>m.text),['unrelated','first','batch noise','response-2','follow-up']);
  assert.equal(last.messages.at(-2).isSelf,true);
  assert.equal(last.messages.at(-2).replyToId,'2');
  assert.deepEqual(last.triggerIds,['6']);
});

test('cache sessions follow each group and role history and rotate when a history is cleared',async()=>{
  const {calls,bot}=start(false);
  for(const [index,room] of ['room','other','room'].entries()){
    bot.receive(message(index,'next',room));
    await bot.flush();
  }
  const ids=calls.map(c=>c.session);
  assert.deepEqual(calls.map(c=>c.role),['interest','main','interest','main','interest','main']);
  assert.equal(new Set(ids).size,4);
  assert.deepEqual(ids.slice(4),ids.slice(0,2));
  for(const call of calls){
    assert.match(call.session,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.ok(!call.content.includes(call.session));
  }
  bot.gateHistories.delete('room');
  bot.receive(message(3,'new gate'));
  await bot.flush();
  assert.ok(!ids.includes(calls.at(-2).session));
  assert.equal(calls.at(-1).session,ids[1]);
});

test('Main compacts autonomously and includes delivered bot turns only, excluding skipped messages',async()=>{
  const {calls,bot}=start(true);
  for(const [id,text] of [['skip1','excluded'],['2','visible'],['3','second'],['4','last']]){
    bot.receive(message(id,text));await bot.flush();
  }
  const compact=calls.find(r=>r.role==='mainCompact');
  assert.ok(compact.session);
  assert.ok(calls.filter(r=>r.role==='mainCompact').every(r=>r.session===compact.session));
  assert.ok(calls.filter(r=>r.role!=='mainCompact').every(r=>r.session!==compact.session));
  assert.equal(new Set(calls.filter(r=>r.role==='main').map(r=>r.session)).size,1);
  assert.match(compact.data.excerpts,/visible/);
  assert.ok(calls.filter(r=>r.role==='mainCompact').some(r=>r.data.excerpts.includes('response-2')));
  assert.doesNotMatch(JSON.stringify(calls.filter(r=>r.role!=='interest')),/excluded/);
  assert.equal(bot.mainHistories.get('room').stats().refined,2);
  assert.equal(bot.gateHistories.get('room').stats().compactions,0);
  const main=calls.filter(r=>r.role==='main').at(-1);
  assert.equal(main.data.historySummary.text,'summary of admitted turns');
  assert.deepEqual(main.data.triggerIds,['4']);
});

test('failed outbound text never enters main history, late batches do not see a later direct turn',async()=>{
  const {calls,bot}=start(false,true);
  bot.receive(message(1,'first'));
  await bot.flush();
  bot.receive(message(2,'old batch'));
  bot.receive({...message(3,'future @'),mentionedBot:true});
  await bot.flush();
  const main=calls.filter(r=>r.role==='main');
  assert.doesNotMatch(main.at(-1).content,/future @|response-3/);
  assert.ok(calls.every(r=>!r.content.includes('response-1')));
  const lateGate=calls.filter(r=>r.role==='interest').at(-1);
  assert.doesNotMatch(lateGate.content,/future @|response-3/);
});

test('supplemental evidence counts against the main budget and never persists in the prefix',()=>{
  const h=new GateHistory('main');
  const a=messageSchema.parse(message(1,'文'.repeat(1000)));
  h.admit([a],1);
  const before=h.prepare('main','batch',[a],4096,256,{imageDetail:{basis:'x'.repeat(1200)}});
  assert.ok(Buffer.byteLength(before.content)+256<=4096);
  const b=messageSchema.parse(message(2,'next'));
  h.admit([b],2);
  assert.doesNotMatch(h.prepare('main','batch',[b],4096,256).content,/imageDetail/);
});
