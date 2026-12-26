import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { loadConfig } from '../../bin/harness/config.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';

const cfg = loadConfig(new URL('../../config/harness.json', import.meta.url));
const groupId = 'qq:42:group:test';
const msg = (id, fields={}) => ({id:String(id), groupId, text:'消息'+id, userId:'alice', ...fields});
const at = id => msg(id,{mentionedBot:true});
function setup(t, decide, ports={}) {
  t.mock.timers.enable({apis:['setTimeout','Date'], now:1700000000000});
  const gates=[], mains=[], sent=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete({role,content}) {
    const data=JSON.parse(content);
    if (role==='interest') {
      gates.push(data);
      return {text:JSON.stringify({reply:true,needRag:false,interestScore:10,...await decide?.(data)})};
    }
    mains.push(data);
    return {text:'{"text":"收到了"}'};
  }}});
  const host=new Harness(cfg,{models,output:{async send(r){sent.push(r);}},...ports});
  t.after(()=>host.stop());
  const advance=async ms=>{t.mock.timers.tick(ms);await host.scheduler.idle();};
  return {host,gates,mains,sent,advance};
}

test('15 seconds from the first ordinary message or 20 arrivals, whichever is first',async t=>{
  const {host,advance,gates}=setup(t);
  host.receive(msg(1));
  await advance(14999);
  host.receive(msg(2));
  assert.equal(gates.length,0);
  await advance(1);
  assert.deepEqual(gates[0].triggerIds,['1','2']);
  for(let i=3;i<=22;i++) host.receive(msg(i));
  await advance(0);
  assert.equal(gates[1].triggerIds.length,20);
});

test('visible quotes stay on the focused group question, not bystanders, ambient chatter or supplements',async t=>{
  const {host,advance,sent,mains}=setup(t,({triggerIds})=>triggerIds.length>1 ? {focus:[0]} : {reason:'感兴趣'});
  const accept=(m,reference)=>host.receive(m,undefined,{reference,registered:()=>false,register:()=>false});
  accept(msg(1),'idx-A');
  accept(msg(2,{userId:'bob'}),'idx-B');
  await advance(15000);
  accept(msg(3),'idx-C');
  await advance(15000);
  accept(at(4),'idx-D');
  accept(msg(5),'idx-E');
  await advance(3000);
  host.receive(at(6));
  await advance(3000);
  assert.deepEqual(sent.map(r=>[r.replyToId,r.reference]),[['1','idx-A'],['3',undefined],['5','idx-D'],['6',undefined]]);
  assert.doesNotMatch(JSON.stringify(mains),/idx-/);
});

test('same speaker supplements preserve @, complete trigger set and independent deadlines',async t=>{
  const mentions=[];
  const {host,advance,gates,sent}=setup(t,()=>({focus:[0],needMentionContext:true}),{
    mentions:{observe(){},scheduler:{idle(){},cancelAll(){},busy:false},start(m){mentions.push(m.id);}},
  });
  host.receive(at(1));
  await advance(2000);
  host.receive(msg(2,{userId:'bob',mentionedBot:true}));
  await advance(999);
  host.receive(msg(3));
  await advance(2001);
  assert.deepEqual(gates.map(g=>g.triggerIds),[['2']]);
  await advance(999);
  assert.deepEqual(sent.map(r=>r.sourceIds),[['2'],['1','3']]);
  assert.deepEqual(mentions,['2','3']);
  assert.equal(host.busy,false);
});

test('half a sentence may defer twice, final gate at nine seconds cannot loop',async t=>{
  const {host,advance,gates,mains,sent}=setup(t,()=>({defer:true}));
  host.receive(at(1));
  await advance(3000);
  assert.equal(host.busy,true);
  assert.equal(mains.length,0);
  await advance(3000);
  await advance(2600);
  host.receive(msg(2));
  await advance(399);
  assert.equal(sent.length,0);
  await advance(1);
  assert.deepEqual(gates.map(g=>g.canDefer),[true,true,false]);
  assert.deepEqual(sent.map(r=>r.sourceIds),[['1','2']]);
  assert.equal(host.busy,false);
});

test('gate reclaims only the right speaker’s supplement received during inference',async t=>{
  const hold=Promise.withResolvers();
  const {host,gates,advance,sent}=setup(t,()=>gates.length===1?hold.promise:{});
  host.receive(at(1));
  t.mock.timers.tick(3000);
  await tick();
  host.receive(msg(2,{userId:'bob'}));
  host.receive(msg(3));
  hold.resolve({defer:true});
  await advance(0);
  await advance(3000);
  assert.deepEqual(sent.map(r=>r.sourceIds),[['1','3']]);
  await host.flush();
  assert.deepEqual(sent.at(-1).sourceIds,['2']);
});

test('private supplements stay local, cancellation and withdrawal remove timers',async t=>{
  const {host,gates,advance,sent,mains}=setup(t);
  const pm=id=>msg(id,{explicit:true,groupId:'qq:42:friend:alice'});
  host.receive(pm(1));
  host.receive(at(2));
  await advance(1500);
  host.receive(pm(3));
  host.withdraw(groupId,'2');
  await advance(2999);
  assert.equal(gates.length,0);
  await advance(1);
  assert.deepEqual(sent[0].sourceIds,['1','3']);
  host.receive(at(4));
  host.cancelGroups(()=>true);
  await advance(20000);
  assert.equal(gates.length,0);
  assert.equal(mains.length,1);
  assert.deepEqual(mains[0].triggerIds,['1','3']);
});

test('a slow gate folds in an on-time supplement but cannot wait past the original deadline',async t=>{
  const hold=Promise.withResolvers();
  const {host,gates,advance,sent}=setup(t,()=>gates.length===1?hold.promise:{defer:true});
  host.receive(at(1));
  t.mock.timers.tick(3000);
  await tick();
  t.mock.timers.tick(2000);
  host.receive(msg(2));
  t.mock.timers.tick(4100);
  host.receive(msg(3));
  hold.resolve({defer:true});
  await advance(0);
  assert.deepEqual(gates.map(g=>g.canDefer),[true,false]);
  assert.deepEqual(sent.map(r=>r.sourceIds),[['1','2']]);
  await host.flush();
  assert.deepEqual(sent.at(-1).sourceIds,['3']);
});

test('a request for silence beats both the direct threshold and a spurious defer flag',async t=>{
  const {host,gates,advance,sent}=setup(t,()=>({defer:true,reason:'明确要求安静'}));
  host.receive(at(1));
  await advance(3000);
  await advance(9000);
  assert.equal(host.busy,false);
  assert.equal(gates.length,1);
  assert.equal(sent.length,0);
});
