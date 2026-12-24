import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {translate} from '../../bin/plugin/qq/gateway.js';

const cfg=loadConfig(new URL('../../config/harness.json',import.meta.url));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
function setup({failAck=false,enabled=true}={}) {
  const running={regular:0,named:0},peak={...running};
  const sent=[],started=[],calls=[],pending=[],tasks=[];
  let authorized=true;
  function provider(key) {
    return {available:()=>enabled,async generate(request,signal){
      const work=Promise.withResolvers();
      pending.push({work,key,signal,id:request.messageId});
      started.push(request);
      peak[key]=Math.max(peak[key],++running[key]);
      try{return await work.promise;}finally{running[key]--;}
    }};
  }
  const model=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req) {
    const input=JSON.parse(req.content);
    calls.push({role:req.role,...input,image:req.drawing});
    return {text:JSON.stringify({text:'contextual '+input.stage})};
  }}});
  const bot=new Harness(cfg,{models:model,draw:{codex:provider('regular'),endpoints:new Map([['red',provider('named')],['blue',provider('named')]])},
    output:{async send(reply){if(failAck && reply.sequence===1)throw Error('receipt failed');sent.push(reply);}},
    onTask:t=>tasks.push(t)});
  const access={reference:'REFIDX_example',registered:()=>authorized,register:()=>false};
  const submit=(id,model='',room='A',user='user')=>bot.receive({id:String(id),userId:user,groupId:'qq:123:group:'+room,
    text:'/draw '+(model?'#'+model+' ':'')+'scene '+id},undefined,access);
  return {bot,submit,sent,started,peak,calls,pending,tasks,revoke:()=>authorized=false};
}

test('only named prompts normalize full-width punctuation and enforce exactly one ASCII space after every comma',async()=>{
  const {bot,started,pending}=setup();
  const raw='山，水。sky．fog,blue,   green，\t白云,\n风，　　光,,末尾，';
  const access={registered:()=>true,register:()=>false};
  bot.receive({id:'regular',groupId:'room',userId:'u',text:'/draw '+raw});
  bot.receive({id:'named',groupId:'room',userId:'u',text:'/draw #red '+raw},undefined,access);
  await bot.scheduler.idle();
  assert.equal(started.find(r=>!r.model).prompt,raw);
  assert.equal(started.find(r=>r.model==='red').prompt,'山, 水.sky.fog, blue, green, 白云, 风, 光, 末尾, ');
  for(const p of pending)p.work.resolve(png);
  await bot.flush();
});

test('named prompts keep the last mark of each adjacent comma/period run before spacing',async()=>{
  const {bot}=setup();
  const signal=new AbortController().signal;
  for(const [prompt,expected] of [
    ['甲，，。乙。。,丙','甲.乙, 丙'],
    ['甲.，．,   乙，,．  丙','甲, 乙.  丙'],
    ['，，开头...中段。．，',', 开头.中段, '],
    ['sky,,,\tblue...','sky, blue.'],
    ['(cat:1.25)，，dog!。','(cat:1.25), dog!.'],
  ]){
    const normalized=await bot.drawings.prepare({model:'red',prompt},signal);
    assert.equal(normalized.prompt,expected);
    assert.equal((await bot.drawings.prepare(normalized,signal)).prompt,expected);
  }
});

test('regular and named work run simultaneously, each strictly FIFO and serial, even for the same OpenID',async()=>{
  const {bot,submit,sent,started,peak,calls,pending}=setup();
  submit(1);submit(2);submit(3,'red');submit(4,'blue');
  await bot.scheduler.idle();
  assert.deepEqual(started.map(r=>r.messageId),['1','3']);
  assert.deepEqual(bot.drawings.snapshot().regular,{running:true,waiting:1});
  assert.deepEqual(bot.drawings.snapshot().named,{running:true,waiting:1});
  assert.deepEqual(sent.map(r=>r.segments[0].text),['contextual accepted','contextual accepted','已开始绘图','已开始绘图']);
  assert.equal(sent[0].reference,'REFIDX_example');
  assert.equal(sent[2].reference,undefined);
  pending[1].work.resolve(png);await tick();
  assert.deepEqual(started.map(r=>r.messageId),['1','3','4']);
  pending[0].work.resolve(png);await tick();
  assert.deepEqual(started.map(r=>r.messageId),['1','3','4','2']);
  pending[2].work.resolve(png);pending[3].work.resolve(png);
  await bot.flush();
  assert.deepEqual(peak,{regular:1,named:1});
  assert.equal(sent.length,8);
  for(const reply of sent.filter(s=>s.sequence===2)){
    assert.deepEqual(reply.segments.at(-1),{type:'image',data:png});
    const named=Number(reply.replyToId)>2;
    assert.equal(reply.segments.length,named?1:2);
    if(!named)assert.equal(reply.segments[0].text,'contextual finished');
  }
  assert.deepEqual(calls.map(c=>[c.role,c.stage]),[['main','accepted'],['main','accepted'],['main','finished'],['main','finished']]);
  assert.ok(calls.filter(c=>c.stage==='finished').every(c=>c.image.equals(png)));
  assert.equal(bot.gateHistories.size+bot.mainHistories.size,0);
});

test('a delivered image releases the lane while another group remains busy',async()=>{
  const {bot,submit,pending,sent}=setup();
  submit(1);
  submit(2);
  await bot.scheduler.idle();
  const hold=Promise.withResolvers();
  bot.scheduler.enqueue('direct','other-room',[],async()=>{await hold.promise;return 'observed';});
  await tick();
  pending[0].work.resolve(png);
  await tick();
  assert.equal(sent.filter(r=>r.sequence===2).length,1);
  assert.equal(bot.scheduler.busy,true);
  assert.equal(pending[1].id,'2');
  pending[1].work.resolve(png);
  await tick();
  assert.equal(bot.drawings.snapshot().regular.running,false);
  hold.resolve();
  await bot.flush();
});

test('each lane allows five waiters, only a full lane cools repeated rejections for 60 seconds',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const {bot,submit,sent,started,calls,pending}=setup();
  for(let i=1;i<=6;i++)submit(i);
  submit(7);
  submit(8,'','B');
  submit(9,'red');
  await bot.scheduler.idle();
  assert.equal(bot.drawings.snapshot().regular.waiting,5);
  assert.equal(calls.filter(r=>r.stage==='accepted').length,6);
  assert.equal(calls.filter(r=>r.stage==='full').length,1);
  assert.equal(sent.find(s=>s.replyToId==='7').segments[0].text,'contextual full');
  assert.ok(!sent.some(s=>s.replyToId==='8'));
  assert.equal(started[1].model,'red');
  t.mock.timers.tick(59999);submit(10);
  await bot.scheduler.idle();
  assert.equal(calls.filter(r=>r.stage==='full').length,1);
  t.mock.timers.tick(1);submit(11);
  await bot.scheduler.idle();
  assert.equal(calls.filter(r=>r.stage==='full').length,2);
  pending[0].work.resolve(png);await tick();
  submit(12);await bot.scheduler.idle();
  assert.equal(sent.find(s=>s.replyToId==='12').segments[0].text,'contextual accepted');
  for(let i=0;i<6;i++) submit(20+i,'blue');
  await bot.scheduler.idle();
  assert.equal(bot.drawings.snapshot().named.waiting,5);
  assert.equal(sent.find(s=>s.replyToId==='25').segments[0].text,'contextual full');
  bot.cancelGroups(()=>true);
  for(const p of pending)p.work.resolve(png);
  await bot.flush();
  assert.equal(bot.drawings.snapshot().regular.running,false);
  assert.equal(bot.drawings.snapshot().named.running,false);
});

test('missing, unready or revoked providers never fake a start, failed receipts prevent generation',async()=>{
  const a=setup({enabled:false});
  a.submit(1);a.submit(2,'red');a.submit(3,'unknown');
  await a.bot.flush();
  assert.equal(a.started.length,0);
  assert.equal(a.calls.length,0);
  assert.equal(a.sent.some(r=>r.segments[0].text==='已开始绘图'),false);
  const b=setup({failAck:true});
  b.submit(4);b.submit(5,'red');await b.bot.flush();
  assert.equal(b.started.length,0);
  assert.equal(b.tasks.filter(t=>t.state==='failed').length,2);
  const c=setup();
  c.submit(6,'red');c.submit(7,'blue');
  await c.bot.scheduler.idle();
  c.revoke();
  c.pending[0].work.resolve(png);
  await c.bot.flush();
  assert.equal(c.started.length,1);
  assert.ok(c.sent.every(r=>r.sequence===1));
});

test('a failed job releases its slot and chat commands remain responsive during drawing',async()=>{
  const {bot,submit,pending,sent}=setup();
  submit(1);submit(2);await bot.scheduler.idle();
  bot.receive({id:'third',groupId:'qq:123:group:A',userId:'user',text:'/status'});
  await bot.scheduler.idle();
  assert.match(sent.at(-1).segments[0].text,/在线时长/);
  pending[0].work.reject(Error('provider secret'));
  await tick();
  assert.equal(pending[1].id,'2');
  pending[1].work.resolve(png);await bot.flush();
  assert.equal(sent.filter(s=>s.sequence===2).length,2);
  assert.doesNotMatch(JSON.stringify(sent),/provider secret/);
  const event=translate('123','GROUP_AT_MESSAGE_CREATE',{id:'d',group_openid:'A',timestamp:new Date().toISOString(),
    author:{member_openid:'U'},content:'/draw snow',message_scene:{ext:['msg_idx=REFIDX_abc==','auth_token=hidden']}});
  assert.equal(event.sender.replyIndex,'REFIDX_abc==');
  assert.doesNotMatch(JSON.stringify(event.message),/REFIDX_|auth_token/);
});
