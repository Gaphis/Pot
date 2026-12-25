import {modelReply} from './tool-fixtures.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as turn} from 'node:timers/promises';
import {BridgeError} from '../../bin/bridge/protocol.js';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {ScheduledTasks} from '../../bin/harness/scheduled-tasks.js';
import {nextRun,beijing,scheduleTool,resolveMorning} from '../../bin/harness/timing.js';
import {answerSchema} from '../../bin/harness/agents.js';
import {Controller} from '../../bin/admin/controller.js';
import {QQGateway,translate} from '../../bin/plugin/qq/gateway.js';
import {encode} from '../../bin/plugin/onebot11/codec.js';

const cfg={ ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const start=Date.parse('2026-12-25T23:59:00+08:00');
const room='qq:123:group:G';
const sender=(id,fields={})=>({id:String(id),groupId:room,userId:'alice',timestamp:Date.now(),...fields});
const create=(when,kind='reminder',text='喝水')=>({action:'create',source:0,kind,when,text,...(kind==='agent' && {prompt:text})});
const op=(action,id)=>({action,source:0,...(id && {id})});
const json=modelReply;
const pick=s=>s.match(/#([a-f0-9]{10})/)[1];
function workspace(t){
  const path=mkdtempSync(join(tmpdir(),'pot-schedules-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}
function fixture(t){
  const path=join(workspace(t),'tasks.sqlite');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start});
  const events=[];
  const tasks=new ScheduledTasks(path,e=>{if(e)events.push(e);});
  t.after(()=>tasks.close());
  return {path,tasks,events};
}

test('Beijing calendar times, weekday rollover and intervals never inherit the host timezone',()=>{
  assert.equal(beijing(start),'2026-12-25 23:59:00');
  assert.equal(beijing(nextRun({afterSeconds:90},start)),'2026-12-26 00:00:30');
  assert.equal(beijing(nextRun({time:'00:00'},start)),'2026-12-26 00:00:00');
  assert.equal(beijing(nextRun({time:'23:59',weekdays:[5]},start)),'2027-01-01 23:59:00');
  assert.equal(beijing(nextRun({time:'08:30',weekdays:[1,2,3,4,5]},start)),'2026-12-28 08:30:00');
  assert.equal(beijing(nextRun({at:'2028-02-29T13:02'},start)),'2028-02-29 13:02:00');
  assert.equal(nextRun({everyMinutes:4},start+11*60000,start),start+12*60000);
  assert.equal(nextRun({everyMinutes:3,startAt:'2026-12-26 00:00'},start),start+60000);
  for(const at of ['2027-02-29 12:00','2026-12-25 23:58','2026-12-26 24:00'])assert.throws(()=>nextRun({at},start));
  for(const when of [{afterSeconds:-1},{time:'26:00'},{time:'11:11',weekdays:[]},{everyMinutes:0},{at:'tomorrow'}])
    assert.equal(scheduleTool.safeParse(create(when)).success,false);
});

test('actions are scoped to bot, conversation and actual author, including list, result, edits and cancellation',async t=>{
  const {tasks,path}=fixture(t);
  const other='qq:123:group:B';
  const cross='qq:555:group:G';
  const sent=[];
  tasks.bind([room,other,cross],async job=>{sent.push(job);});
  const original=create({afterSeconds:20});
  const confirmation=tasks.execute(sender(1),original);
  assert.match(confirmation,/今天（12月25日）23:59:20/);
  const id=pick(confirmation);
  assert.equal(pick(tasks.execute(sender(1),original)),id);
  assert.equal(tasks.snapshot().rows.length,1);
  assert.doesNotMatch(JSON.stringify(tasks.snapshot()),/alice|喝水/);
  if(process.platform!=='win32')assert.equal(statSync(path).mode&0o777,0o600);
  for(const fields of [{userId:'bob'},{groupId:other},{groupId:cross}]){
    for(const action of ['result','update','cancel','list']){
      const tool=op(action,action==='list'?undefined:id);
      if(action==='update')tool.text='wrong';
      assert.doesNotMatch(tasks.execute(sender('other',fields),tool),new RegExp(id+'|喝水|已取消|已更新'));
    }
  }
  assert.match(tasks.execute(sender(2),{...op('update',id),when:{afterSeconds:60},text:'散步'}),/改好/);
  t.mock.timers.tick(21000);
  assert.equal(sent.length,0);
  const list=tasks.execute(sender(3),op('list'));
  assert.ok(list.includes(id)&&list.includes('散步'));
  assert.match(tasks.execute(sender(4),op('cancel',id)),/已取消/);
  t.mock.timers.tick(60000);
  await tasks.idle();
  assert.equal(sent.length,0);
  assert.equal(tasks.snapshot().rows.length,0);
});

test('offline restarts coalesce missed runs, keep the interval anchor and protect against duplicate deliveries',async t=>{
  const {tasks,path}=fixture(t);
  const calls=[];
  async function send(job,signal,save){calls.push(job);save('收到 '+job.text);}
  tasks.bind([room],send);
  const id=pick(tasks.execute(sender(1),create({everyMinutes:10})));
  tasks.execute(sender(2),create({afterSeconds:86400*45}));
  await tasks.close();
  t.mock.timers.tick(45*60000);
  const reboot=new ScheduledTasks(path);
  t.after(()=>reboot.close());
  reboot.bind([],send);
  reboot.tick();
  assert.equal(calls.length,0);
  reboot.bind([room],send);
  reboot.tick();
  reboot.tick();
  await reboot.idle();
  assert.equal(calls.length,1);
  assert.equal(calls[0].id,id);
  assert.equal(reboot.snapshot().rows[0].due,start+50*60000);
  assert.match(reboot.execute(sender(3),op('result',id)),/收到 喝水/);
  t.mock.timers.tick(5*60000);
  await reboot.idle();
  assert.equal(calls.length,2);
  assert.equal(calls[1].replyTo,undefined);
  assert.equal(reboot.snapshot().rows[1].due,start+45*86400000);
});

test('cancelling active generation and revoking a chat discard queued and late results',async t=>{
  const {tasks}=fixture(t);
  const active=Promise.withResolvers();
  let signal;
  tasks.bind([room],async(job,s,save)=>{signal=s;await active.promise;save('late');});
  const id=pick(tasks.execute(sender(1),create({afterSeconds:1},'agent')));
  t.mock.timers.tick(1000);
  assert.equal(signal.aborted,false);
  tasks.execute(sender(2),op('cancel',id));
  assert.equal(signal.aborted,true);
  tasks.execute(sender(3),create({time:'10:00'}));
  tasks.forget(room);
  active.resolve();
  await tasks.idle();
  tasks.bind([room],async()=>assert.fail());
  assert.equal(tasks.snapshot().rows.length,0);
});

test('a failed push is never retried; only its creator can recover its saved result, including after a restart',async t=>{
  const {tasks,path,events}=fixture(t);
  let sends=0;
  tasks.bind([room],async(job,s,save)=>{sends++;save('任务摘要');throw new BridgeError('QQ_SEND_403','secret');});
  const id=pick(tasks.execute(sender(1),create({afterSeconds:60})));
  t.mock.timers.tick(60000);await tasks.idle();
  assert.equal(events[0].status,'QQ_SEND_403');
  assert.doesNotMatch(JSON.stringify(events),/secret|任务摘要/);
  await tasks.close();
  const again=new ScheduledTasks(path);
  t.after(()=>again.close());
  again.bind([room],async()=>{sends++;});
  again.tick();await again.idle();
  assert.equal(sends,1);
  assert.match(again.execute(sender(2),op('result',id)),/任务摘要/);
  assert.doesNotMatch(again.execute(sender(3,{userId:'bob'}),op('result',id)),/任务摘要/);
  assert.equal(pick(again.execute(sender(1),create({afterSeconds:60}))),id);
});

function bot(t,respond,ports={}){
  const {tasks}=fixture(t);
  const sent=[],calls=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    const data=JSON.parse(req.content);
    calls.push({role:req.role,data,system:req.system,tools:req.tools?.map(t=>t.name)});
    return req.role==='interest'?json({reply:true,needRag:false,reason:'直接请求'}):respond(data,req);
  }}});
  const host=new Harness(cfg,{models,schedules:tasks,output:{async send(r){sent.push(r);}},...ports});
  tasks.bind([room],host.runScheduled.bind(host));
  const ask=async(id,text,fields={})=>{
    host.receive({...sender(id),text,mentionedBot:true,...fields});
    await host.flush();
  };
  return {host,tasks,calls,sent,ask};
}

test('Main chooses the timer tool, static reminders require no extra inference, /tasks is deterministic',async t=>{
  const {ask,sent,calls,tasks}=bot(t,data=>data.scheduleFeedback?json({text:'好呀，{{time}}提醒你喝水'}):
    data.triggerIds.includes('req')?json({schedule:create({afterSeconds:60})}):json({text:'普通聊天'}));
  await ask('req','一分钟后提醒我喝水');
  assert.equal(calls[1].data.now,'2026-12-25 23:59:00');
  assert.match(calls[1].system,/schedule/);
  assert.equal(sent[0].segments[0].text,'好呀，明天（12月26日）00:00提醒你喝水');
  const id=tasks.snapshot().rows[0].id;
  await ask('list','/tasks');
  assert.ok(sent[1].segments[0].text.includes(id));
  await ask('foreign','/tasks cancel '+id,{userId:'bob'});
  assert.match(sent[2].segments[0].text,/没有找到/);
  t.mock.timers.tick(59999);
  assert.equal(sent.length,3);
  t.mock.timers.tick(1);await tasks.idle();
  assert.equal(sent[3].replyToId,'req');
  assert.equal(sent[3].sequence,2);
  assert.equal(sent[3].segments[0].text,'喝水');
  assert.equal(calls.length,3);
  await ask('plain','提到“定时提醒”但没有委托');
  assert.equal(sent.at(-1).segments[0].text,'普通聊天');
  assert.equal(tasks.snapshot().rows.filter(r=>r.due!==null).length,0);
});

test('scheduled Main can delegate one WebFetch in the background without leaking chat history or blocking chat',async t=>{
  const work=Promise.withResolvers(),startWeb=Promise.withResolvers();
  const {host,tasks,calls,sent,ask}=bot(t,(data,req)=>{
    if(data.triggerIds.includes('req'))return json({schedule:create({time:'00:10'},'agent','搜索版本，概括变化')});
    if(data.triggerIds.includes('chat'))return json({text:'照常回复'});
    if(data.web)return json({text:'核对结果 [1]'});
    return json({webFetch:{prompt:'核实公开版本'}});
  },{research:async(group,task,signal)=>{
    startWeb.resolve();await work.promise;
    return {status:'found',summary:'核实资料',sources:[]};
  }});
  await ask('req','每天零点十分搜版本。历史隐私不可传递');
  t.mock.timers.tick(11*60000);
  await startWeb.promise;
  host.receive({...sender('chat'),text:'还在吗',mentionedBot:true});
  await host.scheduler.idle();
  assert.equal(sent.at(-1).segments[0].text,'照常回复');
  work.resolve();
  await tasks.idle();
  const main=calls.filter(c=>c.role==='main' && c.system.includes('到期的定时任务'));
  assert.equal(main.length,2);
  assert.doesNotMatch(JSON.stringify(main),/历史隐私|还在吗|alice/);
  assert.equal(main[1].data.web.summary,'核实资料');
  assert.equal(sent.length,3);
  assert.equal(sent.at(-1).proactive,true);
  assert.equal(sent.at(-1).replyToId,undefined);
  assert.match(sent.at(-1).segments[0].text,/核对结果/);
});

test('task invocations reject recursive planning, foreign targets, follow-up actions and fabricated success',async t=>{
  const tool=create({afterSeconds:2},'agent','定时整理');
  assert.equal(answerSchema.safeParse({schedule:{...tool,groupId:'other'}}).success,false);
  assert.equal(answerSchema.safeParse({schedule:tool,webFetch:{prompt:'x'}}).success,false);
  const {tasks,sent,ask}=bot(t,()=>json({text:'我已经设置好了',schedule:tool}));
  await ask('req','两秒后帮我整理');
  assert.doesNotMatch(sent[0].segments[0].text,/我已经设置好了/);
  t.mock.timers.tick(2000);
  await tasks.idle();
  assert.equal(sent.length,1);
  assert.equal(tasks.snapshot().rows.length,1);
  assert.equal(tasks.snapshot().rows[0].status,'INVALID_MAIN_SCHEMA');
});

test('proactive QQ and OneBot sends carry no invented reply IDs',async t=>{
  const requests=[];
  const gateway=new QQGateway({appId:'123',appSecret:'fixture'},{
    allowReply:g=>g===room,
  },{async api(path,token,body){
    if(path==='/app/getAppAccessToken')return {access_token:'fake',expires_in:7200};
    requests.push([path,body]);return {id:'sent'};
  }});
  t.after(()=>gateway.close());
  const reply={groupId:room,proactive:true,segments:[{type:'text',text:'test'}],sourceIds:[]};
  await gateway.send(reply,new AbortController().signal);
  assert.deepEqual(requests,[['/v2/groups/G/messages',{msg_type:0,content:'test'}]]);
  await assert.rejects(gateway.send({...reply,groupId:'qq:123:group:other'},new AbortController().signal),{code:'QQ_DENIED'});
  const encoded=encode({selfId:'8',groups:['20'],friends:[]},{...reply,groupId:'ob11:8:group:20'});
  assert.deepEqual(encoded.params.message,[{type:'text',data:{text:'test'}}]);
});

test('official controller restores permitted tasks then removes them on revocation without exposing the prompt',async t=>{
  const dir=workspace(t),file=join(dir,'admin.local.json');
  let hooks,panel;
  const sent=[];
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('Fixture');});
  t.mock.method(QQGateway.prototype,'send',async r=>{sent.push(r);return {id:'sent-'+sent.length};});
  const prompt='fixed reminder only';
  const provider={async complete(r){
    return r.role==='interest'?json({reply:true,needRag:false,reason:'感兴趣',interestScore:10}):json({schedule:create({time:'09:30'},'reminder',prompt)});
  }};
  async function launch(){
    const models=new ModelRouter(cfg,'deepseek',{deepseek:provider});
    panel=new Controller(cfg,file,models,true,'ws://127.0.0.1:6700',false,undefined,true);
    await panel.action('qq-connect',{appId:'123',appSecret:'local-test-only'});
  }
  t.after(async()=>{await panel.shutdown();});
  const mode=(read,reply)=>panel.action('qq-mode',{kind:'group',id:'G',appId:'123',read,reply});
  const push=async(id,text,author='alice')=>{
    const frame=translate('123','GROUP_MESSAGE_CREATE',{id,group_openid:'G',content:text,
      author:{member_openid:author},timestamp:new Date().toISOString()});
    hooks.receive(frame.peer,frame.message,frame.images,frame.sender);
    await panel.live.flush();
  };
  await launch();
  await push('discover','test');
  await mode(true,false);
  await push('readonly','每天早上提醒我');
  assert.equal(panel.snapshot().scheduledTasks.rows.length,0);
  await mode(true,true);
  await push('allowed','早上提醒我');
  const snapshot=panel.snapshot().scheduledTasks;
  assert.equal(snapshot.rows.length,1);
  assert.doesNotMatch(JSON.stringify(snapshot),/alice|fixed reminder|qq:123/);
  assert.equal(sent.length,1);
  const id=snapshot.rows[0].id;
  await panel.shutdown();
  await launch();
  assert.equal(panel.snapshot().scheduledTasks.rows[0].id,id);
  await push('list','/tasks');
  assert.ok(sent.at(-1).segments[0].text.includes(prompt));
  await push('else','/tasks cancel '+id,'bob');
  assert.equal(panel.snapshot().scheduledTasks.rows.length,1);
  await mode(true,false);
  assert.equal(panel.snapshot().scheduledTasks.rows.length,0);
  await mode(true,true);
  assert.equal(panel.snapshot().scheduledTasks.rows[0].id,id);
  await mode(false,false);
  await mode(true,true);
  assert.equal(panel.snapshot().scheduledTasks.rows.length,0);
});

test('real timer fires from a model decision and delivers only to its original room',{timeout:4500},async t=>{
  const schedules=new ScheduledTasks(join(workspace(t),'actual.sqlite'));
  t.after(()=>schedules.close());
  const receipt=Promise.withResolvers(),replies=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(r){
    if(r.role==='interest')return json({reply:true,needRag:false});
    return json({schedule:create({afterSeconds:1})});
  }}});
  const host=new Harness(cfg,{models,schedules,output:{async send(r){replies.push(r);if(r.sequence===2)receipt.resolve();}}});
  schedules.bind([room],host.runScheduled.bind(host));
  host.receive({...sender('request'),text:'一秒后提醒我喝水',mentionedBot:true});
  await host.flush();
  assert.equal(replies.length,1);
  const timeout=setTimeout(()=>receipt.reject(new Error('late timer')),3500);
  try{await receipt.promise;}finally{clearTimeout(timeout);}
  await schedules.idle();
  assert.equal(replies.length,2);
  assert.equal(replies[1].groupId,room);
  assert.equal(replies[1].replyToId,'request');
  assert.equal(schedules.snapshot().rows[0].status,'sent');
});

test('a batch with different speakers cannot dispatch a timer on behalf of another speaker',async t=>{
  const {host,tasks,sent}=bot(t,()=>json({schedule:create({afterSeconds:1})}));
  host.receive({...sender(1),text:'一个普通问题'});
  host.receive({...sender(2,{userId:'bob'}),text:'讨论别人的提醒'});
  await host.flush();
  assert.deepEqual(tasks.snapshot().rows,[]);
  assert.equal(sent.length,0);
});

test('even saturated agent workers leave delivery capacity for an ordinary timer',async t=>{
  const {tasks}=fixture(t);
  const hold=Promise.withResolvers(),started=[];
  const groups=[room,'qq:123:group:B','qq:123:group:C','qq:123:group:D'];
  tasks.bind(groups,async job=>{
    started.push(job.kind);
    if(job.kind==='agent')await hold.promise;
  });
  for(const groupId of groups)tasks.execute(sender('slow',{groupId}),create({afterSeconds:1},'agent'));
  tasks.execute(sender('quick'),create({afterSeconds:2}));
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.deepEqual(started,['agent','agent','reminder']);
  hold.resolve();
  await tasks.idle();
  tasks.tick();
  await tasks.idle();
  assert.equal(started.length,5);
});

test('overnight 明早 uses the upcoming morning in Beijing without changing explicit dates, weekdays or recurring rules',()=>{
  const at=ts=>Date.parse(ts+'+08:00');
  const morning={at:'2030-04-19 07:00'};
  const sent=at('2030-04-18T02:30:00');
  const next=(rule=morning,request='明早七点提醒我浇花',base=sent)=>beijing(nextRun(resolveMorning(rule,request,base),base));
  for(const base of ['00:00:00','02:30:00','05:59:59']){
    assert.equal(next(morning,'请明早七点提醒我浇花',at('2030-04-18T'+base)),'2030-04-18 07:00:00');
  }
  assert.equal(next(morning,'明天早上七点'),'2030-04-18 07:00:00');
  assert.equal(next({time:'07:00'}),'2030-04-18 07:00:00');
  assert.equal(next({afterSeconds:(at('2030-04-19T07:00:00')-sent)/1000}),'2030-04-18 07:00:00');
  assert.equal(next({at:'2027-01-01 07:00'},'明早七点',at('2026-12-31T00:01:00')),'2026-12-31 07:00:00');
  for(const text of ['明早（4月19日）七点','明早 19 号七点','周五明早七点','明早 4/19 七点','2030-04-19 明早七点','明早星期五七点','明早七点开始每天叫醒我','明天晚上给我发消息']){
    assert.equal(next(morning,text),'2030-04-19 07:00:00');
  }
  assert.equal(next(morning,'明早七点',at('2030-04-18T06:00:00')),'2030-04-19 07:00:00');
  assert.equal(next({at:'2030-04-19 04:00'},'明早四点',at('2030-04-18T05:00:00')),'2030-04-19 04:00:00');
  assert.deepEqual(resolveMorning({time:'07:00',weekdays:[4]},'明早七点',sent),{time:'07:00',weekdays:[4]});
});

test('a pre-dawn reminder normalizes the date before commit and fires once at 07:00',async t=>{
  const {ask,tasks,calls,sent}=bot(t,data=>data.scheduleFeedback ? json({text:'好，{{time}}我提醒你浇花～'}) :
    json({schedule:create({at:'2030-04-19 07:00'},'reminder','该浇花啦')}));
  const requested=Date.parse('2030-04-18T02:30:00+08:00');
  t.mock.timers.setTime(requested+9000);
  await ask('water','请明早七点提醒我浇花',{timestamp:requested});
  const due=Date.parse('2030-04-18T07:00:00+08:00');
  assert.equal(tasks.snapshot().rows[0].due,due);
  assert.equal(sent[0].segments[0].text,'好，今天（04月18日）07:00我提醒你浇花～');
  assert.deepEqual(calls.map(r=>r.tools),[undefined,['schedule_create','schedule_list'],undefined]);
  assert.equal(calls.at(-1).data.scheduleFeedback.due,due);
  assert.equal(calls.at(-1).data.scheduleFeedback.id,undefined);
  t.mock.timers.setTime(due-1);
  tasks.tick();assert.equal(sent.length,1);
  t.mock.timers.setTime(due);
  tasks.tick();await tasks.idle();
  assert.equal(sent.length,2);
  assert.equal(sent[1].segments[0].text,'该浇花啦');
  assert.equal(sent[1].proactive,true);
  t.mock.timers.setTime(due+86400000);
  tasks.tick();await tasks.idle();
  assert.equal(sent.length,2);
});

test('Main looks up only current-user tasks before changing, listing and cancelling without a public ID',async t=>{
  const {ask,sent,calls,tasks}=bot(t,data=>{
    const id=data.triggerIds.at(-1);
    const f=data.scheduleFeedback;
    if(!f){
      if(id==='create')return json({schedule:create({time:'09:00'})});
      return json({schedule:{action:'list',source:0,purpose:id}});
    }
    if(f.action==='list'){
      if(id==='list')return json({text:'还有一个喝水提醒'});
      const ref=f.entries[0].id;
      if(id==='update')return json({schedule:{...op('update',ref),when:{time:'13:30',weekdays:[1,3,5]}}});
      return json({schedule:op('cancel',ref)});
    }
    if(f.action==='cancel')return json({text:'好，喝水提醒取消啦'});
    return json({text:'好呀，{{time}}提醒你喝水'});
  });
  tasks.execute(sender('other',{userId:'bob'}),create({time:'06:00'},'agent','别人的任务'));
  await ask('create','每天九点提醒我喝水');
  await ask('list','我还有哪些提醒？');
  await ask('update','把喝水时间改成每周一三五下午一点半');
  await ask('cancel','取消刚才那个喝水提醒');
  assert.deepEqual(calls.filter(c=>c.role==='main').map(c=>c.tools),
    [['schedule_create','schedule_list'],undefined,['schedule_create','schedule_list'],undefined,
      ['schedule_create','schedule_list'],['schedule_update'],undefined,['schedule_create','schedule_list'],['schedule_cancel'],undefined]);
  assert.doesNotMatch(JSON.stringify(calls),/别人的任务/);
  assert.doesNotMatch(JSON.stringify(sent),/编号|#[a-f0-9]{10}|\/tasks/);
  assert.match(sent[2].segments[0].text,/每周一、三、五.*13:30/);
  assert.equal(sent.at(-1).segments[0].text,'好，喝水提醒取消啦');
  assert.equal(tasks.snapshot().rows.length,1);
  assert.match(tasks.execute(sender('check',{userId:'bob'}),op('list')),/别人的任务/);
});

test('ambiguous targets can be clarified, fabricated targets and write attempts during list cannot mutate jobs',async t=>{
  const {ask,sent,tasks}=bot(t,data=>{
    const id=data.triggerIds.at(-1);
    if(!data.scheduleFeedback)return json({schedule:{...op('list'),purpose:id==='read'?'list':'cancel'}});
    if(id==='ambiguous')return json({text:'取消早上的，还是晚上的？'});
    return json({schedule:op('cancel',id==='read'?data.scheduleFeedback.entries[0].id:'deadbeef00')});
  });
  tasks.execute(sender(1),create({time:'08:00'}));
  tasks.execute(sender(2),create({time:'20:00'}));
  await ask('ambiguous','取消喝水的');
  await ask('read','我有什么提醒');
  await ask('wrong','取消我说的那个');
  assert.match(sent[0].segments[0].text,/早上.*晚上/);
  assert.doesNotMatch(JSON.stringify(sent),/编号|#[a-f0-9]{10}|\/tasks/);
  assert.equal(tasks.snapshot().rows.length,2);
});

test('a lost confirmation does not repeat a committed operation or show an invented date',async t=>{
  const {ask,sent,tasks}=bot(t,data=>data.scheduleFeedback ?
    json({text:'明天六点，{{time}}我叫你'}) : json({schedule:create({time:'09:00'})}));
  await ask('add','每天九点提醒喝水');
  assert.equal(tasks.snapshot().rows.length,1);
  assert.match(sent[0].segments[0].text,/每天.*09:00/);
  assert.doesNotMatch(sent[0].segments[0].text,/六点|编号|\/tasks/);
});

test('asking for a past result works without an ID and never exposes another sender’s result',async t=>{
  const {ask,sent,tasks}=bot(t,data=>{
    if(!data.scheduleFeedback)return json({schedule:{...op('list'),purpose:'result'}});
    return json({schedule:op('result',data.scheduleFeedback.entries[0].id)});
  });
  tasks.execute(sender('one'),create({afterSeconds:1},'reminder','自己的内容'));
  tasks.execute(sender('two',{userId:'bob'}),create({afterSeconds:1},'reminder','别人的内容'));
  t.mock.timers.tick(1000);await tasks.idle();
  await ask('query','刚才的提醒再发给我看看');
  assert.equal(sent.at(-1).segments[0].text,'自己的内容');
});

test('the date guard applies to an update, but does not reinterpret a stored recurrence on a text-only edit',async t=>{
  const {tasks}=fixture(t);
  const now=Date.parse('2030-04-18T02:30:00+08:00');
  t.mock.timers.setTime(now);
  tasks.bind([room],async()=>{});
  const id=pick(tasks.execute(sender('first'),create({time:'11:30'})));
  tasks.execute(sender('text',{text:'明早的那条改成浇花'}),{...op('update',id),text:'浇花'});
  assert.equal(tasks.snapshot().rows[0].due,Date.parse('2030-04-18T11:30:00+08:00'));
  tasks.execute(sender('update',{text:'改到明早七点'}),{...op('update',id),when:{at:'2030-04-19 07:00'}});
  assert.equal(tasks.snapshot().rows[0].due,Date.parse('2030-04-18T07:00:00+08:00'));
});

test('a timer for an earlier message in a batch records its actual target in both histories',async t=>{
  const {host,sent}=bot(t,()=>json({schedule:create({afterSeconds:5})}));
  host.receive(sender('first',{text:'五秒后提醒我喝水'}));
  host.receive(sender('last',{text:'谢谢'}));
  await host.flush();
  assert.equal(sent.length,1);
  assert.equal(sent[0].replyToId,'first');
  for(const histories of [host.gateHistories,host.mainHistories]){
    const reply=JSON.parse(histories.get(room).snapshot().rows.at(-1));
    assert.ok(reply.isSelf);
    assert.equal(reply.replyToId,'first');
    assert.equal(reply.text,sent[0].segments[0].text);
  }
});

test('pre-delivery retry survives restart, stops after two retries and keeps the original periodic anchor',async t=>{
  const {tasks,path}=fixture(t);
  const attempts=[];
  const fail=async job=>{attempts.push(job.due);throw new BridgeError('BRIDGE_EXIT','offline');};
  tasks.bind([room],fail);
  tasks.invoke(sender(1),create({everyMinutes:10},'agent'));
  t.mock.timers.tick(600000);
  await tasks.idle();
  assert.equal(tasks.snapshot().rows[0].status,'retrying');
  assert.equal(tasks.snapshot().rows[0].due,start+660000);
  await tasks.close();
  const reopened=new ScheduledTasks(path);
  t.after(()=>reopened.close());
  reopened.bind([room],fail);
  for (let i=0;i<2;i++) {t.mock.timers.tick(60000); await reopened.idle();}
  assert.deepEqual(attempts,Array(3).fill(start+600000));
  assert.equal(reopened.snapshot().rows[0].status,'BRIDGE_EXIT');
  assert.equal(reopened.snapshot().rows[0].due,start+1200000);
});

test('temporary inference failures retry once ready but never after a side effect or an uncertain send',async t=>{
  const {tasks}=fixture(t);
  const calls=[];
  tasks.bind([room],async (job,signal,save,beginEffect)=>{
    calls.push(job.text);
    if (job.text==='tool') beginEffect();
    if (job.text==='send') save('sent?');
    if (job.text==='model' && calls.filter(s=>s==='model').length===2) return;
    throw new BridgeError('RATE_LIMITED','temporary');
  });
  for (const name of ['tool','send','model']) tasks.invoke(sender(name),create({afterSeconds:2},'agent',name));
  t.mock.timers.tick(2000);
  await tasks.idle();
  tasks.tick();await tasks.idle();
  tasks.tick();await tasks.idle();
  t.mock.timers.tick(60000);
  await tasks.idle();
  assert.deepEqual(calls.sort(),['model','model','send','tool']);
  assert.ok(tasks.snapshot().rows.every(r=>r.due===null));
});

test('an explicit source recall neutralizes the matching scheduled instruction only',async t=>{
  const {tasks}=fixture(t);
  const sent=[];
  tasks.bind([room],async j=>{sent.push(j.text);});
  tasks.invoke(sender('1'),create({afterSeconds:10},'agent','recalled'));
  tasks.invoke(sender('2'),create({afterSeconds:10},'agent','kept'));
  tasks.withdraw(room,'1','alice');
  tasks.withdraw(room,'2','other');
  t.mock.timers.tick(10000);
  await tasks.idle();
  assert.deepEqual(sent,['kept']);
});

test('only a temporary disconnect restores a claimed pre-send task',async t=>{
  const {tasks}=fixture(t);
  const ready=Promise.withResolvers();
  tasks.bind([room],async(job,signal)=>{
    ready.resolve();
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  tasks.invoke(sender('reconnect'),create({afterSeconds:1},'agent'));
  t.mock.timers.tick(1000);
  await ready.promise;
  tasks.bind([],undefined,true);
  await tasks.idle();
  const deliveries=[];
  tasks.bind([room],async job=>{deliveries.push(job.due);});
  assert.equal(tasks.snapshot().rows[0].status,'retrying');
  t.mock.timers.tick(60000);
  await tasks.idle();
  assert.deepEqual(deliveries,[start+1000]);
  assert.equal(tasks.snapshot().rows[0].status,'sent');
});

test('agent creation prepares a private execution prompt once, time edits preserve it across restart',async t=>{
  const {path,tasks}=fixture(t);
  tasks.bind([room],async()=>assert.fail('old runner'));
  const prompt='核对项目 Alpha 的最新稳定版，列两项变化和发布日期';
  const request={...create({afterSeconds:600},'agent','查版本'),prompt};
  assert.equal(scheduleTool.safeParse({...request,prompt:undefined}).success,false);
  assert.equal(scheduleTool.safeParse({...request,kind:'reminder'}).success,false);
  const result=tasks.invoke(sender('create'),request);
  assert.ok(result.committed);
  assert.doesNotMatch(JSON.stringify([result,tasks.snapshot(),tasks.invoke(sender('list'),op('list'))]),/Alpha/);
  assert.ok(tasks.invoke(sender('update'),{...op('update',result.id),when:{afterSeconds:60}}).committed);
  tasks.close();
  const next=new ScheduledTasks(path);
  t.after(()=>next.close());
  const jobs=[];
  next.bind([room],async job=>{jobs.push(job);});
  t.mock.timers.tick(60000);
  await next.idle();
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].text,'查版本');
  assert.equal(jobs[0].prompt,prompt);
});

test('scheduled agent receives the prepared instructions only with no late group lookup or nested timers',async t=>{
  const prompt='独立任务：查询 Alpha 的最新版本，输出两行摘要';
  const {tasks,calls,ask,sent}=bot(t,data=>{
    if (data.triggerIds.includes('plan'))
      return json({schedule:{...create({afterSeconds:3},'agent','每天查版本'),prompt}});
    return json({text:'已核对'});
  });
  await ask('plan','三秒后处理上面的事，聊天原文不应带过去');
  t.mock.timers.tick(3000);
  await tasks.idle();
  const run=calls.find(c=>c.system.includes('到期的定时任务'));
  assert.deepEqual(run.data.messages.map(m=>m.text),[prompt]);
  assert.doesNotMatch(JSON.stringify(run.data),/每天查版本|不应带过去/);
  assert.equal(run.tools,undefined);
  assert.equal(sent.at(-1).segments[0].text,'已核对');
});

test('a prepared task cannot add an unrequested page and withdrawing the source after a time edit cancels it',async t=>{
  const {tasks,ask,sent}=bot(t,()=>json({schedule:{...create({afterSeconds:3},'agent','查版本'),
    prompt:'访问 https://example.org/latest'}}));
  await ask('plan','三秒后查版本');
  assert.equal(tasks.snapshot().rows.length,0);
  assert.match(sent[0].segments[0].text,/链接/);
  const {id}=tasks.invoke(sender(1),create({afterSeconds:60},'agent','核对天气'));
  tasks.invoke(sender(2),{...op('update',id),when:{afterSeconds:120}});
  tasks.withdraw(room,'1','alice');
  t.mock.timers.tick(120000);
  await tasks.idle();
  assert.equal(sent.length,1);
  assert.equal(tasks.snapshot().rows[0].status,'cancelled');
});

test('a worker drain lets claimed timers finish and leaves later occurrences for the next instance',async t=>{
  const {tasks,path}=fixture(t);
  const started=[],release=Promise.withResolvers();
  tasks.bind([room],async(job,signal)=>{
    started.push(job.text);
    await release.promise;
    assert.equal(signal.aborted,false);
  });
  tasks.invoke(sender(1),create({afterSeconds:1},'reminder','first'));
  tasks.invoke(sender(2),create({afterSeconds:3},'reminder','next'));
  t.mock.timers.tick(1000);
  assert.deepEqual(started,['first']);
  tasks.pause();
  t.mock.timers.tick(5000);
  tasks.tick();
  release.resolve();
  await tasks.idle();
  assert.deepEqual(started,['first']);
  assert.equal(tasks.snapshot().rows.find(row=>row.due!==null).due,start+3000);
  await tasks.close();
  const replacement=new ScheduledTasks(path);
  t.after(()=>replacement.close());
  replacement.bind([room],async job=>{started.push(job.text);});
  replacement.tick();
  await replacement.idle();
  assert.deepEqual(started,['first','next']);
});
