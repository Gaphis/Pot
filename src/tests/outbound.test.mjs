import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadConfig} from '../../bin/harness/config.js';
import {BridgeError} from '../../bin/bridge/protocol.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {reviewedOutput} from '../../bin/harness/chat/outbound.js';
import {UsageMeter} from '../../bin/harness/usage.js';

const groupId='qq:1:group:local';
const msg=id=>({groupId,id,userId:'member',text:'最好不要发送本句',mentionedBot:true});
const target=(provider,model)=>({provider,model,ready:true,reasoning:'none',images:false,search:false});
function make(review) {
  const sent=[],events=[],requests=[],tasks=[];
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  config.tools.outboundReview=false;
  const usage=new UsageMeter();
  const models=new ModelRouter(config,'deepseek',{
    main:{async complete(r){
      return {text:r.role==='interest'?'{"reply":true,"needRag":false}':'{"text":"准备发送的文本"}'};
    }},
    auditor:{async complete(r,t){
      requests.push({...r,model:t.model});
      return {text:JSON.stringify(await review(r))};
    }},
  },e=>usage.record(e),{...target('main','main-model'),agents:{outbound:target('auditor','review-model')}});
  const ports={models,onTask:t=>tasks.push(t),onReview:c=>events.push(c),
    output:{async send(reply){sent.push(reply);return {id:'receipt'+sent.length};}}};
  const host=new Harness(config,ports);
  const ask=async id=>{host.receive(msg(id));await host.flush();};
  return {sent,events,requests,config,usage,host,ask,tasks,ports};
}

test('outbound checks are opt-in, stateless, use their selected model and cannot send rejected messages',async()=>{
  const {sent,events,requests,config,usage,host,ask,tasks}=make(()=>({verdict:'privacy'}));
  await ask('a');
  assert.equal(requests.length,0);
  config.tools.outboundReview=true;
  await ask('b');
  assert.deepEqual(events,['privacy']);
  assert.equal(sent.length,1);
  assert.equal(requests.length,1);
  const review=requests[0];
  assert.equal(review.role,'outbound');
  assert.equal(review.model,'review-model');
  assert.equal(review.tools,undefined);
  assert.equal(review.cacheSessionId,undefined);
  assert.deepEqual(JSON.parse(review.content),{text:'准备发送的文本'});
  assert.equal(usage.snapshot().session.outbound.calls,1);
  assert.equal(tasks.at(-1).error,'OUTBOUND_BLOCKED');
  assert.doesNotMatch(JSON.stringify(host.mainHistories.get(groupId).snapshot()),/receipt2/);
  config.tools.outboundReview=false;
  await ask('c');
  assert.equal(sent.length,2);
});

test('outbound unavailability or a malformed verdict fails open, but cancellation and revocation never do',async()=>{
  for(const review of [()=>{throw Error('unavailable');},()=>({verdict:'unexpected'})]){
    const {sent,events,config,ask}=make(review);
    config.tools.outboundReview=true;
    await ask('a');
    assert.equal(sent.length,1);
    assert.deepEqual(events,['unavailable']);
  }
  for(const revoke of [true,false]){
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    const {sent,ports,config}=make(()=>{entered.resolve();return release.promise;});
    config.tools.outboundReview=true;
    let allowed=true;
    const output=reviewedOutput(config.tools,{...ports,canReply:()=>allowed});
    const controller=new AbortController();
    const task=output.send({groupId,segments:[{type:'text',text:'pending'}]},controller.signal);
    await entered.promise;
    if(revoke)allowed=false;else controller.abort();
    release.resolve({verdict:'allow'});
    await assert.rejects(task,revoke?{code:'QQ_DENIED'}:{name:'AbortError'});
    assert.equal(sent.length,0);
  }
});

test('review covers transcripts, captions, scheduled results and commands while binary payloads and raw secrets stay local',async()=>{
  const {host,sent,events,requests,config,ports}=make(()=>({verdict:'garbled'}));
  config.tools.outboundReview=true;
  const output=reviewedOutput(config.tools,ports);
  const attempt=segments=>output.send({groupId,segments},new AbortController().signal);
  const data=Buffer.from('synthetic binary');
  for (const parts of [[{type:'voice',transcript:'语音台词',data}],
    [{type:'image',data},{type:'text',text:'配文'}],[{type:'text',text:'损坏\uFFFD'}],
    [{type:'text',text:'Bearer '+'x'.repeat(40)}]])
    await assert.rejects(attempt(parts),{code:'OUTBOUND_BLOCKED'});
  assert.equal(requests.length,2);
  assert.deepEqual(requests.map(r=>JSON.parse(r.content).text),['语音台词','配文']);
  assert.deepEqual(events,['garbled','garbled','garbled','credentials']);
  await assert.rejects(host.runScheduled({groupId,kind:'reminder',id:'scheduled',text:'提醒'},
    new AbortController().signal,()=>assert.fail('must not persist the blocked message')),{code:'OUTBOUND_BLOCKED'});
  host.receive({...msg('command'),text:'/status'});
  await host.flush();
  assert.equal(requests.length,4);
  assert.equal(sent.length,0);
  await attempt([{type:'image',data}]);
  assert.equal(sent.length,1);
});

test('an optional reviewer authentication problem cannot suspend Main using the same provider',async()=>{
  const config=loadConfig(new URL('../../config/harness.json',import.meta.url));
  config.tools.outboundReview=true;
  const sent=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    if(r.role==='outbound') throw new BridgeError('AUTH_FAILED','review account unavailable');
    return {text:r.role==='interest'?'{"reply":true,"needRag":false}':'{"text":"继续聊天"}'};
  }}});
  const host=new Harness(config,{models,canReply:()=>models.ready,output:{async send(r){sent.push(r);}}});
  host.receive(msg('one'));
  await host.flush();
  assert.equal(models.ready,true);
  assert.equal(sent.length,1);
});
