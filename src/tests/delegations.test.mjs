import {modelReply} from './tool-fixtures.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as turn} from 'node:timers/promises';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {WebAgent} from '../../bin/harness/web.js';

const config={ ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const url='https://example.org/guide';
const message=(id,extra={})=>({id,groupId:'room',userId:'alice',text:'问题'+id,mentionedBot:true,...extra});
const ack='我去核对一下最新版本。';
const fixture=(ports={},respond=()=>{})=>{
  const calls=[],sent=[],tasks=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    const data=JSON.parse(r.content),id=data.triggerIds?.at(-1);
    calls.push({role:r.role,id,data,session:r.cacheSessionId});
    const out=respond(r.role,id,data)??(r.role==='interest'?{reply:true,needRag:false}:
      data.web?{text:'核对完了'}:id?.startsWith('web')?{text:ack,webFetch:{prompt:'公开版本'}}:{text:'普通回答'});
    return modelReply(out);
  }}});
  const host=new Harness(config,{models,onTask:t=>tasks.push(t),output:{async send(r){sent.push(r);}},...ports});
  return {host,sent,calls,tasks};
};

test('a confirmed receipt precedes research, later chat sees scoped progress, final uses the original turn',
  {timeout:3000},async()=>{
  const started=Promise.withResolvers(),finish=Promise.withResolvers(),delivered=Promise.withResolvers();
  const sent=[];
  const {host,calls}=fixture({
    output:{async send(reply){
      sent.push(reply);
      if(reply.sequence===1)await delivered.promise;
    }},
    research:async(group,task,signal,progress)=>{
      progress({stage:'fetch',attempted:2,candidates:3,pages:1});
      started.resolve();
      return finish.promise;
    },
  });
  host.receive(message('web'),undefined,{reference:'quote'});
  await turn();
  assert.equal(sent[0].segments[0].text,ack);
  assert.equal(sent[0].reference,'quote');
  assert.equal(host.background.busy,false);
  delivered.resolve();
  await started.promise;
  await host.scheduler.idle();
  assert.equal(host.background.busy,true);
  assert.equal(host.delegations.snapshot(()=>'*')[0].web.pages,1);
  host.receive(message('new'));
  host.receive(message('other',{userId:'bob'}));
  host.receive(message('status',{text:'/status'}));
  await host.scheduler.idle();
  assert.match(sent.find(r=>r.replyToId==='status').segments[0].text,/读取网页.*已读 1 页/);
  assert.equal(sent.filter(r=>r.replyToId==='web').length,1);
  const main=id=>calls.find(c=>c.role==='main' && c.id===id);
  assert.match(main('new').data.pendingTasks[0],/读取网页/);
  assert.equal(main('other').data.pendingTasks,undefined);
  assert.equal(main('new').data.messages.at(-2).text,ack);
  assert.equal(main('new').session,main('web').session);
  finish.resolve({status:'found',sources:[],summary:'temporary evidence'});
  await host.flush();
  assert.deepEqual(sent.filter(r=>r.replyToId==='web').map(r=>r.sequence),[1,2]);
  assert.equal(sent.at(-1).segments[0].text,'核对完了');
  const final=calls.at(-1);
  assert.deepEqual(final.data.messages,main('web').data.messages);
  assert.notEqual(final.session,main('web').session);
  assert.equal(host.delegations.snapshot(()=>'*').length,0);
  host.receive(message('after'));
  await host.flush();
  assert.equal(main('after').data.messages.at(-2).text,'核对完了');
  const gate=calls.find(c=>c.role==='interest' && c.id==='after').data;
  assert.deepEqual(gate.messages.filter(m=>m.isSelf && m.replyToId==='web').map(m=>m.text),[ack,'核对完了']);
  assert.deepEqual(gate.triggerIds,['after']);
  assert.doesNotMatch(JSON.stringify(gate),/temporary evidence|pendingTasks/);
  assert.doesNotMatch(JSON.stringify(main('after').data),/temporary evidence|pendingTasks/);
});

test('a failed receipt never starts research, an unconfirmed final answer never gets a second send',async()=>{
  for(const fail of [1,2]){
    let calls=0;
    const sends=[];
    const {host,tasks}=fixture({
      output:{async send(r){sends.push(r.sequence);if(fail===r.sequence)throw Error('private');}},
      research:async()=>{calls++;return {status:'empty',sources:[]};},
    });
    host.receive(message('web'));
    await host.flush();
    assert.equal(calls,fail-1);
    assert.deepEqual(sends,fail===1?[1]:[1,2]);
    assert.equal(tasks.filter(t=>t.state==='failed').length,1);
    assert.deepEqual(host.delegations.snapshot(String),[]);
    assert.equal(host.mainHistories.get('room').snapshot().rows.length,fail);
  }
});

test('revocation cancels active and queued tasks, with no follow-up or accidental replay',
  {timeout:3000},async()=>{
  const agent=new WebAgent(()=>({search:()=>new Promise(()=>{}),fetch:()=>assert.fail(),summarize:()=>assert.fail()}));
  const {host,sent,calls}=fixture({
    research:(group,task,signal,progress)=>agent.run(group,task,signal,()=>true,()=>{},progress),
  });
  host.receive(message('web1'));
  host.receive(message('web2'));
  await host.scheduler.idle();
  assert.equal(agent.stats.searches,1);
  assert.equal(host.delegations.snapshot(String).length,2);
  host.cancelGroups(g=>g==='room');
  await host.flush();
  assert.equal(agent.stats.cancelled,1);
  assert.equal(agent.stats.failed,0);
  assert.deepEqual(sent.map(r=>r.sequence),[1,1]);
  assert.deepEqual(calls.map(c=>c.role),['interest','main','interest','main']);
  assert.deepEqual(host.delegations.snapshot(String),[]);
});

test('one receipt covers image and explicit memory retrieval, automatic profile reads stay quiet',
  {timeout:3000},async()=>{
  const release=Promise.withResolvers(),events=[];
  const {host,sent,calls}=fixture({
    inspect:async(_,plan)=>{
      if(plan.action!=='inspect')return;
      events.push('detail');
      return {status:'observed',basis:'蓝色'};
    },
    profileEnabled:()=>true,
    profiles:{get:async(_g,_u,level)=>{if(level===2)events.push('recall');return 'profile';}},
    search:{async search(){events.push('search');return [{text:'周末',sourceIds:['ref']}];}},
  },(role,id)=>{
    if(role==='interest' && id==='photo')return {reply:true,needRag:true,imageQuery:{source:1,images:'all'}};
    if(role==='rag')return 'keyword';
  });
  host.receive(message('photo',{attachments:[{kind:'image',id:'foo'}]}),async()=>{
    events.push('prepare');
    assert.equal(sent[0]?.sequence,1);
    await release.promise;
  });
  await host.scheduler.idle();
  assert.match(sent[0].segments[0].text,/原图.*聊天记录/);
  host.receive(message('next'));
  await host.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.replyToId),['photo','next']);
  release.resolve();
  await host.flush();
  assert.deepEqual(events,['prepare','detail','search','recall']);
  assert.deepEqual(sent.map(r=>r.sequence),[1,undefined,2]);
  assert.equal(calls.at(-1).data.imageDetail.basis,'蓝色');
  assert.equal(calls.at(-1).data.evidence[0].text,'周末');
  assert.deepEqual(calls.at(-1).data.triggerIds,['photo']);
});

test('silent photo descriptions preserve the original gate input while subsequent chat continues',
  {timeout:3000},async()=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const {host,sent,calls}=fixture({},(role,id)=>role==='interest' && id==='img'?{reply:false,needRag:false}:undefined);
  host.receive(message('img',{text:'',attachments:[{kind:'image',id:'image'}]}),async m=>{
    started.resolve();
    await release.promise;
    m.attachments[0].description='照片';
  });
  await started.promise;
  host.receive(message('next'));
  await host.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.replyToId),['next']);
  release.resolve();
  await host.flush();
  assert.equal(sent.length,1);
  const gate=calls.find(c=>c.id==='img');
  assert.deepEqual(gate.data.messages.map(m=>m.id),['img']);
  assert.equal(gate.data.messages[0].attachments[0].description,'照片');
});

test('a requested topic lookup is acknowledged, routine profile refresh never blocks a reply',
  {timeout:3000},async()=>{
  const wait=Promise.withResolvers();
  const {host,sent}=fixture({
    profileEnabled:()=>true,profiles:{topics:()=>[{ref:'C01',topic:'猫'}],get:async()=>'猫'},
  },(role,id)=>role==='interest' && id==='recall'?{reply:true,needRag:false,recentRefs:['C01']}:undefined);
  host.background.enqueue('memory','room',[],async()=>{await wait.promise;return 'proposed';});
  host.receive(message('recall'));
  host.receive(message('new'));
  await host.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.sequence),[1,undefined]);
  assert.match(sent[0].segments[0].text,/聊天记录/);
  wait.resolve();
  await host.flush();
  assert.deepEqual(sent.map(r=>r.sequence),[1,undefined,2]);
});

test('drawing preflight and caption generation do not own the only interactive slot',
  {timeout:3000},async()=>{
  const sent=[],hold=Promise.withResolvers(),preparing=Promise.withResolvers();
  const delivering=Promise.withResolvers(),caption=Promise.withResolvers();
  const data=Buffer.from('89504e470d0a1a0a00000000','hex');
  const cfg={...config,scheduling:{...config.scheduling,parallelGroups:1}};
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    const {stage}=JSON.parse(r.content);
    if(r.role==='interest')return {text:'{"reply":true,"needRag":false}'};
    if(stage==='accepted'){preparing.resolve();await hold.promise;}
    if(stage==='finished'){delivering.resolve();await caption.promise;}
    return {text:'{"text":"ok"}'};
  }}});
  const host=new Harness(cfg,{models,draw:{codex:{generate:async()=>data}},
    output:{async send(r){sent.push(r);}}});
  host.receive(message('draw',{text:'/draw cat'}));
  await preparing.promise;
  host.receive(message('next'));
  await turn();
  assert.deepEqual(sent.map(r=>r.replyToId),['next']);
  hold.resolve();
  await delivering.promise;
  host.receive(message('later'));
  await host.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.replyToId),['next','draw','later']);
  caption.resolve();
  await host.flush();
  assert.equal(sent.at(-1).sequence,2);
});

test('recall cancels a delegated source, ignores unrelated notices and preserves other buffered messages',
  {timeout:4000},async()=>{
    const started=Promise.withResolvers(),finish=Promise.withResolvers();
    const {host,sent,calls}=fixture({research:async(_,task,signal)=>{
      started.resolve(signal);
      await finish.promise;
      return {status:'found',summary:'must not send',sources:[]};
    }});
    host.receive(message('web-target'));
    const active=await started.promise;
    host.receive(message('later',{mentionedBot:false}));
    host.receive(message('keep',{mentionedBot:false}));
    host.withdraw('room','unknown');
    host.withdraw('other','web-target');
    host.withdraw('room','later');
    assert.equal(active.aborted,false);
    host.withdraw('room','web-target');
    assert.equal(active.aborted,true);
    finish.resolve();
    await host.flush();
    assert.equal(sent.filter(r=>r.replyToId==='web-target').length,1);
    assert.equal(host.messages.get('room','later'),undefined);
    assert.ok(calls.some(c=>c.id==='keep'));
    assert.ok(!calls.some(c=>c.id==='later'));
    assert.doesNotMatch(JSON.stringify(host.gateHistories.get('room').snapshot()),/问题web-target|问题later/);
  });

test('private lookup receipts never quote a group-style index',async()=>{
  const {host,sent}=fixture({research:async()=>({status:'empty',sources:[]})});
  host.receive(message('web',{groupId:'qq:123:friend:one',explicit:true}),undefined,{reference:'private-ref'});
  await host.flush();
  assert.deepEqual(sent.map(r=>[r.sequence,r.reference]),[[1,undefined],[2,undefined]]);
  await host.stop();
});
