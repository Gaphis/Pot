import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {parseCommand} from '../../bin/harness/commands.js';
import {loadConfig} from '../../bin/harness/config.js';
import {Harness} from '../../bin/harness/harness.js';
import {ModelRouter} from '../../bin/harness/models.js';
import {translate} from '../../bin/plugin/qq/gateway.js';

const cfg=loadConfig(new URL('../../config/harness.json',import.meta.url));
const png=Buffer.from('89504e470d0a1a0a00000000','hex');
const incoming=(id,text,extra={})=>({id:String(id),text,groupId:'room',userId:'speaker',...extra});
function app(ports={}) {
  const sent=[],requests=[],tasks=[];
  const models=new ModelRouter(cfg,'deepseek',{deepseek:{async complete(req){
    requests.push({role:req.role,data:JSON.parse(req.content)});
    return {text:req.role==='interest'?'{"reply":true,"needRag":false,"interestScore":9}':'{"text":"reply"}'};
  }}});
  const bot=new Harness(cfg,{models,output:{async send(r){sent.push(r);}},onTask:t=>tasks.push(t),...ports});
  return {bot,sent,requests,tasks};
}

test('only anchored outer commands match, and QQ mentions do not become part of the prompt',()=>{
  const parse=(text,mentionedBot=false)=>parseCommand({text,mentionedBot});
  assert.deepEqual(parse(' <@!123> /MODEL ',true),{name:'model',argument:''});
  assert.deepEqual(parse('/status<@abcd>',true),{name:'status',argument:''});
  assert.deepEqual(parse('/draw  white snow\nred sky'),{name:'draw',argument:'white snow\nred sky'});
  assert.equal(parse('画图：雪山'),undefined);
  assert.equal(parse('画图 雪山'),undefined);
  assert.equal(parse('＠/draw red fox',true).argument,'red fox');
  for(const text of ['帮我介绍一下 /model','他让我画图 雪景','画图软件有哪些','/statuspage',
    '/models','<@someone> /status','请解释\n/status','〔转发〕 /model','/drawn']){
    assert.equal(parse(text),undefined);
  }
  const frame=translate('123','GROUP_MESSAGE_CREATE',{id:'q',group_openid:'g',timestamp:new Date().toISOString(),
    author:{member_openid:'u'},message_type:103,content:'这条消息什么意思？',msg_elements:[{content:'/status'}]});
  assert.equal(parseCommand(frame.message),undefined);
});

test('command priority bypasses the language model, preparation, histories and pending batch',async()=>{
  let prepared=0,decisions=0;
  const {bot,requests,sent,tasks}=app({onDecision:()=>decisions++});
  bot.receive(incoming(1,'普通发言'));
  bot.receive(incoming(2,'问题',{mentionedBot:true}));
  const command=incoming(3,'/status',{attachments:[{id:'a',kind:'image'}]});
  assert.equal(bot.receive(command,async()=>{prepared++;}).status,'queued');
  assert.equal(bot.receive(command).status,'duplicate');
  bot.receive(incoming(4,'/model'));
  bot.receive(incoming(5,'/help'));
  bot.receive(incoming(6,'/draw private-prompt'));
  await bot.flush();
  assert.equal(prepared,0);
  assert.equal(decisions,2);
  assert.deepEqual(sent.map(r=>r.replyToId),['3','4','5','6','2','1']);
  assert.deepEqual(sent[0].sourceIds,['3']);
  assert.match(sent[0].segments[0].text,/在线/);
  assert.match(sent[1].segments[0].text,/deepseek-flash/);
  assert.match(sent[2].segments[0].text,/\/draw #模型/);
  assert.doesNotMatch(sent[2].segments[0].text,/画图/);
  assert.match(sent[3].segments[0].text,/绘图服务尚未配置/);
  assert.equal(tasks.filter(t=>t.kind==='command'&&t.state==='completed').length,4);
  assert.equal(bot.messages.get('room','3'),undefined);
  bot.receive(incoming(7,'追问'));await bot.flush();
  assert.doesNotMatch(JSON.stringify([requests,sent]),/private-prompt/);
  assert.doesNotMatch(JSON.stringify(requests),/\/model|\/status|绘图服务|模型配置/);
});

test('commands leave ordinary aggregation timers intact and work without a live inference client',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bot,sent,requests}=app();
  bot.receive(incoming(1,'普通消息'));
  t.mock.timers.tick(14500);
  bot.receive(incoming(2,'/status'));
  await bot.scheduler.idle();
  assert.equal(requests.length,0);
  assert.equal(sent.length,1);
  t.mock.timers.tick(500);await bot.scheduler.idle();
  assert.deepEqual(sent.map(r=>r.replyToId),['2','1']);
  const isolated=app({models:new ModelRouter(cfg,'deepseek',{})});
  isolated.bot.receive(incoming(3,'/status'));
  await isolated.bot.flush();
  assert.equal(isolated.sent[0].segments[0].text,'在线时长 00:00:00\n状态 不可用');
});

test('status contains only connection uptime and availability, including after reconnect',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10000});
  let since=Date.now();
  const {bot,sent,requests}=app({onlineSince:()=>since});
  t.mock.timers.tick((26*3600+2*60+3)*1000);
  bot.receive(incoming(1,'/status'));
  await bot.flush();
  assert.deepEqual(sent[0].segments,[{type:'text',text:'在线时长 26:02:03\n状态 可用'}]);
  since=Date.now();
  t.mock.timers.tick(5000);
  bot.receive(incoming(2,'/status'));
  await bot.flush();
  assert.equal(sent[1].segments[0].text,'在线时长 00:00:05\n状态 可用');
  assert.equal(requests.length,0);
});

test('model list deduplicates names and marks Main even if interest uses a different model',async()=>{
  const config=structuredClone(cfg);
  config.profiles.deepseek.main.model='current';
  const models=new ModelRouter(config,'deepseek',{deepseek:{
    async listModels(){return ['first','current','first','third'];},
    async complete(){throw Error('should not infer');},
  }});
  const {bot,sent}=app({models});
  bot.receive(incoming(1,'/model'));
  await bot.flush();
  assert.deepEqual(sent[0].segments,[{type:'text',text:'模型列表：\nfirst\ncurrent √\nthird'}]);
});

test('an injected draw handler receives only this request and signal, and is never invoked on disabled, self or duplicate events',async()=>{
  const draws=[];
  const {bot,requests,sent}=app({gateOnly:g=>g==='quiet'?'quiet':undefined,
    draw:{codex:{generate:async(r,signal)=>{draws.push(r);signal.throwIfAborted();return png;}}}});
  const m=incoming(1,'/draw 雪山');
  assert.equal(bot.receive({...m,groupId:'quiet'}).status,'observed');
  assert.equal(bot.receive({...m,isSelf:true}).status,'self');
  bot.receive(m);bot.receive(m);
  bot.receive(incoming(2,'/draw'));
  bot.receive(incoming(3,'/model change'));
  await bot.flush();
  assert.deepEqual(draws,[{prompt:'雪山',groupId:'room',userId:'speaker',messageId:'1'}]);
  assert.equal(sent.find(r=>r.sequence===2).segments.at(-1).data,png);
  assert.match(sent.find(r=>r.replyToId==='2').segments[0].text,/提示词/);
  assert.match(sent.find(r=>r.replyToId==='3').segments[0].text,/不能切换/);
  assert.deepEqual(requests.map(r=>r.role),['main','main']);
  assert.equal(bot.gateHistories.size+bot.mainHistories.size,0);
});

test('a cancelled draw task does not deliver a late asset or trigger fallback chat',async()=>{
  const resume=Promise.withResolvers();
  let signal;
  const {bot,requests,sent}=app({draw:{codex:{generate:async(_,s)=>{signal=s;await resume.promise;return png;}}}});
  bot.receive(incoming(1,'/draw test'));
  await tick();
  bot.cancelGroups(g=>g==='room');
  assert.equal(signal.aborted,true);
  resume.resolve();await bot.flush();
  assert.equal(sent.length,1);
  assert.equal(sent[0].sequence,1);
  assert.deepEqual(requests.map(r=>r.role),['main']);
});

test('changing reply policy while a command is queued suppresses drawing and delivery',async()=>{
  let blocked=false,draws=0;
  const {bot,requests,sent}=app({
    gateOnly:()=>blocked?'read-only':undefined,
    draw:{codex:{generate:async()=>{draws++;return png;}}},
  });
  bot.receive(incoming(1,'/draw 一片森林'));
  bot.receive(incoming(2,'/status'));
  blocked=true;
  await bot.flush();
  assert.equal(draws,0);
  assert.equal(sent.length,0);
  assert.equal(requests.length,0);
});

test('auth storage failures and duplicates are silent, with no fallback into drawing or chat',async()=>{
  const {bot,requests,sent}=app({draw:{codex:{generate:async()=>{throw Error('drawing must not be called');}}}});
  const access={register:()=>{throw Error('storage unavailable');},registered:()=>false};
  bot.receive(incoming(1,'/draw auth transient-test'),undefined,access);
  bot.receive(incoming(2,'/draw auth unknown'));
  bot.receive(incoming(3,'/draw auth invalid more'),undefined,access);
  await bot.flush();
  assert.equal(sent.length,0);
  assert.equal(requests.length,0);
  assert.equal(bot.messages.get('room','1'),undefined);
});

test('regular messages redact credential-bearing segments before storage, inference and repeat comparison',async t=>{
  const {bot,requests,sent}=app();
  t.after(()=>bot.stop());
  const groupId='qq:123:group:fixture';
  const secret='x'.repeat(28);
  const text='参考 https://example.org/guide?q=chat 以及 Bearer '+secret;
  const first=incoming('a',text,{groupId,mentionedBot:true,senderName:'token='+secret,
    embedded:[{path:'1',kind:'quote',text:'app_secret='+secret,sender:'ghp_'+secret}],
    attachments:[{id:'img',kind:'image',description:'api_key='+secret}]});
  bot.receive(first);
  await bot.flush();
  assert.ok(requests.some(r=>r.role==='main'));
  assert.equal(first.text,text,'the caller owns the original event');
  const input=JSON.stringify([requests,bot.messages.get(groupId,'a'),
    bot.gateHistories.get(groupId).snapshot(),bot.mainHistories.get(groupId).snapshot()]);
  assert.equal(input.includes(secret),false);
  assert.ok(input.includes('https://example.org/guide?q=chat'));
  assert.match(input,/凭据已移除/);
  for(const userId of ['b','c'])bot.receive(incoming(userId,'Bearer '+secret,{groupId,userId}));
  await bot.flush();
  assert.ok(!sent.some(s=>s.repeat));
});
