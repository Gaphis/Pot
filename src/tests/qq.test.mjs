import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QQGateway, translate } from '../../bin/plugin/qq/gateway.js';
import { Controller } from '../../bin/admin/controller.js';
import { loadConfig } from '../../bin/harness/config.js';
import { directRouter } from './role-fixtures.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const example = {
  id: 'ROBOT1.0_' + 'a'.repeat(170), timestamp: '2026-12-20T09:43:05+08:00',
  group_openid: 'G1', author: { member_openid: 'U1' }, content: '在吗？',
  mentions: [{ is_you: true }], attachments: [{ content_type: 'image/png', url: 'private-link' }],
  message_scene: { ext: ['auth_token=secret'] },
};
const login = { appId: '123', appSecret: 'private-test-secret' };

test('official group and private events keep distinct OpenID scopes and remove raw credentials', () => {
  const { message } = translate('123', 'GROUP_MESSAGE_CREATE', example);
  assert.equal(message.mentionedBot, true);
  assert.equal(message.groupId, 'qq:123:group:G1');
  assert.equal(message.id, example.id);
  assert.equal(message.attachments[0].kind, 'image/png');
  assert.doesNotMatch(JSON.stringify(message), /private-link|auth_token/);
  assert.equal(translate('123','GROUP_MESSAGE_CREATE',{ ...example, mentions: [] }).message.mentionedBot, false);
  assert.equal(translate('123','GROUP_AT_MESSAGE_CREATE',{ ...example, mentions: [] }).message.mentionedBot, true);
  assert.equal(translate('123','GROUP_MESSAGE_CREATE',{ ...example, author: { ...example.author, bot: true } }), undefined);
  assert.equal(translate('123','OTHER',example), undefined);
  const pm = translate('123','C2C_MESSAGE_CREATE',{ ...example, author: { user_openid: 'G1' } });
  assert.equal(pm.message.groupId, 'qq:123:friend:G1');
  assert.equal(pm.message.explicit, true);
});

test('concurrent QQ token renewal shares one request, retries after failure and bounds invalid TTL',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  let attempts=0;
  const gateway=new QQGateway(login,{},{
    async api(path){
      if(path==='/app/getAppAccessToken'){
        attempts++;
        if(attempts===1)throw Error('offline');
        return {access_token:'test-'+attempts,expires_in:attempts===2?'bad':undefined};
      }
      if(path.endsWith('/info'))return {group_openid:'G1',group_name:'group'};
      return {recv_msg_setting:'only_mention'};
    },
  });
  t.after(()=>gateway.close());
  await assert.rejects(gateway.accessToken(),/offline/);
  assert.deepEqual(await Promise.all([gateway.accessToken(),gateway.accessToken()]),['test-2','test-2']);
  assert.equal(await gateway.groupName('G1'),'group');
  assert.equal(attempts,2);
  t.mock.timers.setTime(310000);
  assert.deepEqual(await Promise.all([gateway.groupScope('G1'),gateway.groupName('G1')]),['only_mention','group']);
  assert.equal(attempts,3);
  await gateway.groupName('G1');
  assert.equal(attempts,3);
});

test('official handshake waits for READY, checks heartbeat and sends only a passive text reply', async t => {
  const frames = [], requests = [], events = [], failures = [];
  const socket = Object.assign(new EventEmitter(), { readyState: 1, terminate() { this.readyState = 3; },
    send: data => frames.push(JSON.parse(data)) });
  const transport = {
    async api(path, token, body) {
      requests.push({ path, token, body });
      if (path === '/app/getAppAccessToken') return { access_token: 'private-access', expires_in: '7200' };
      if (path.endsWith('/bot_state')) return {recv_msg_setting:'only_mention'};
      if (path.endsWith('/files')) return {file_info:'scoped-media-token'};
      if (path.endsWith('/info')) return {group_openid:'G1',group_name:'  读书\u0000会 ',owner_openid:'ignored'};
      if (path === '/gateway') return { url: 'wss://api.bot.qq.com/websocket/' };
      return { id: 'sent',ext_info:{ref_idx:'sent-index'} };
    },
    connectSocket: () => socket,
  };
  const changes = [], interruptions = [];
  const gateway = new QQGateway(login, { online: n => events.push(n),
    interruptRepeat: group => interruptions.push(group),
    scopeChanged: (id,scope) => changes.push([id, scope]),
    membership: (id,joined) => changes.push([id, joined]), allowReply: id => id === 'qq:123:group:G1', receive: (p,m) => events.push(m), failed: x => failures.push(x) }, transport);
  t.after(() => gateway.close());
  await gateway.start();
  const push = frame => socket.emit('message', Buffer.from(JSON.stringify(frame)));
  push({ op: 10, d: { heartbeat_interval: 1000 } });
  assert.equal(frames[0].d.token, 'QQBot private-access');
  assert.equal(frames[0].d.intents, 1 << 25);
  push({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: example });
  assert.equal(events.length, 0);
  push({ op: 0, t: 'READY', d: { user: { username: 'Pot' } } });
  push({ op: 0, t: 'GROUP_MESSAGE_CREATE', d: { ...example, content:'', mentions:[], attachments:[{content_type:'voice'}] } });
  assert.deepEqual(interruptions, ['qq:123:group:G1']);
  push({ op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 7, d: example });
  push({ op:0, t:'GROUP_ADD_ROBOT', d:{group_openid:'G2',op_member_openid:'private'} });
  push({ op:0, t:'GROUP_DEL_ROBOT', d:{group_openid:'G2'} });
  push({ op:0, t:'GROUP_ADD_ROBOT', d:{group_openid:'invalid id'} });
  push({op:0,t:'GROUP_BOT_RECV_SCOPE_CHANGE',d:{group_openid:'G1',recv_msg_setting:'all'}});
  assert.deepEqual(changes,[['G2',true],['G2',false],['G1','all']]);
  assert.equal(events[0], 'Pot');
  assert.equal(events[1].id, example.id);
  const receipt=await gateway.send({ groupId: events[1].groupId, replyToId: example.id, segments: [{ type:'text',text:'你好' }] }, new AbortController().signal);
  const followUp=translate('123','GROUP_MESSAGE_CREATE',{...example,message_type:103,msg_elements:[{msg_idx:'sent-index'}]});
  assert.equal(receipt.reference,followUp.sender.refs.parent);
  assert.equal(receipt.id,'sent');
  assert.doesNotMatch(JSON.stringify(receipt),/sent-index/);
  await assert.rejects(gateway.send({ groupId:'qq:123:group:G2',replyToId:example.id,
    segments:[{type:'text',text:'blocked'}] },new AbortController().signal),{code:'QQ_DENIED'});
  assert.equal(requests.length, 3);
  assert.equal(requests[2].path, '/v2/groups/G1/messages');
  assert.equal(await gateway.groupScope('G1'),'only_mention');
  assert.equal(requests[3].path,'/v2/groups/G1/bot_state');
  assert.equal(requests[3].body,undefined);
  assert.equal(await gateway.groupName('G1'),'读书 会');
  assert.equal(requests[4].path,'/v2/groups/G1/info');
  assert.equal(requests[4].body,undefined);
  assert.equal(await gateway.groupName('G2'),undefined);
  assert.equal(await gateway.groupName('../invalid'),undefined);
  assert.equal(requests.length,6);
  assert.deepEqual(requests[2].body, { content:'你好', msg_type:0, msg_id:example.id, msg_seq:1 });
  const signal=new AbortController().signal;
  const image=Buffer.from('89504e470d0a1a0a00000000','hex');
  const target={groupId:events[1].groupId,replyToId:'draw-1',sourceIds:['draw-1']};
  await gateway.send({...target,reference:'REFIDX_123==',sequence:1,segments:[{type:'text',text:'接单'}]},signal);
  assert.deepEqual(requests[6].body.message_reference,{message_id:'REFIDX_123=='});
  await gateway.send({...target,sequence:2,segments:[{type:'text',text:'成图'},{type:'image',data:image}]},signal);
  assert.equal(requests[7].path,'/v2/groups/G1/files');
  assert.deepEqual(requests[7].body,{file_type:1,srv_send_msg:false,file_name:'drawing.png',file_data:image.toString('base64')});
  assert.deepEqual(requests[8].body,{msg_type:7,msg_id:'draw-1',msg_seq:2,content:'成图',media:{file_info:'scoped-media-token'}});
  await gateway.send({...target,replyToId:'draw-2',sequence:2,segments:[{type:'image',data:image}]},signal);
  assert.equal(requests[10].body.msg_id,'draw-2');
  assert.equal(Object.hasOwn(requests[10].body,'content'),false);
  for (const [extension, signature] of [['gif','GIF89a123456'],['webp','RIFF1234WEBP']]) {
    const data = Buffer.from(signature);
    const segments = [{type:'image', data}];
    await assert.rejects(gateway.send({...target,segments},signal),{code:'QQ_IMAGE_SIZE'});
    await gateway.send({...target,replyToId:'second',repeat:true,segments},signal);
    assert.equal(requests.at(-2).body.file_name,'repeat.'+extension);
    assert.equal(requests.at(-2).body.file_data,data.toString('base64'));
    assert.deepEqual(requests.at(-1).body,{msg_type:7,msg_id:'second',msg_seq:1,media:{file_info:'scoped-media-token'}});
  }
  const sticker={digest:'a'.repeat(64),description:'开心'};
  await gateway.send({...target,segments:[{type:'image',data:Buffer.from('GIF89a123456'),sticker}]},signal);
  assert.equal(requests.at(-2).body.file_name,'sticker.gif');
  const webp=Buffer.from('RIFF1234WEBP');
  await gateway.send({...target,segments:[{type:'image',data:webp,sticker}]},signal);
  assert.equal(requests.at(-2).body.file_name,'sticker.webp');
  assert.deepEqual(Buffer.from(requests.at(-2).body.file_data,'base64'),webp);
  assert.equal(requests.at(-1).body.msg_type,7);
  assert.equal(requests.at(-1).body.content,undefined);
  await gateway.send({...target,repeat:true,segments:[{type:'text',text:'复读原文'}]},signal);
  assert.equal(requests.at(-1).body.content,'复读原文');
  await gateway.send({...target,repeat:true,segments:[{type:'text',text:'配文'},{type:'image',data:image}]},signal);
  assert.equal(requests.at(-1).body.content,'配文');
  await assert.rejects(gateway.send({...target,segments:[{type:'image',data:Buffer.alloc(5*1024*1024)}]},signal),{code:'QQ_IMAGE_SIZE'});
  await assert.rejects(gateway.send({ groupId:'qq:999:group:G1', replyToId:example.id }, new AbortController().signal), { code:'QQ_TARGET' });
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.deepEqual(frames[1], { op:1, d:7 });
  push({ op:11 });
  push({ op:9 });
  assert.equal(failures.length, 1);
  assert.equal(socket.readyState, 3);
});

test('QQ overload counts an authorized message once and retains it for later context without a reply',async t=>{
  const dir=mkdtempSync(root+'tmp/qq-overload-');
  const config=loadConfig(root+'config/harness.json');
  const panel=new Controller(config,join(dir,'settings.json'),directRouter(config),true,'ws://127.0.0.1:6700');
  t.after(async()=>{await panel.shutdown();rmSync(dir,{recursive:true,force:true});});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function(){hooks=this.hooks;hooks.online('fixture');});
  t.mock.method(QQGateway.prototype,'send',async()=>assert.fail('overloaded input cannot send'));
  await panel.action('qq-connect',login);
  await panel.action('qq-access',{groups:['G1'],gateGroups:[],friends:[]});
  await panel.action('send-mode',{enabled:true});
  for(let i=0;i<32;i++)panel.live.scheduler.enqueue('direct','busy',[String(i)],async()=>'skipped');
  const {message,peer}=translate('123','GROUP_AT_MESSAGE_CREATE',{...example,id:'overflow',attachments:[]});
  hooks.receive(peer,message);
  hooks.receive(peer,message);
  await panel.live.flush();
  const state=panel.snapshot();
  assert.deepEqual(state.counts,{received:1,replies:0,sent:0});
  assert.equal(state.members.rows[0].count,1);
  assert.equal(state.gateContexts[0].retained,1);
  assert.equal(panel.live.messages.get(message.groupId,'overflow').text,message.text);
  assert.equal(state.usage.session.calls,0);
  await panel.disconnect();
  assert.equal(JSON.parse(readFileSync(join(dir,'qq-members.local.json'),'utf8')).members[0].count,1);
});

test('failed authentication does not expose error details or connect a socket', async () => {
  const failures = [];
  const gateway = new QQGateway(login, { failed: message => failures.push(message) }, {
    async api() { throw new Error(login.appSecret); },
    connectSocket: () => assert.fail('must not connect'),
  });
  await gateway.start();
  assert.equal(failures.length, 1);
  assert.doesNotMatch(failures[0], /private-test-secret/);
});

test('QQ resumes with a fresh token, accepts ordered replays and discards expired sessions', async t => {
  const session = {}, received = [], names = [], failures = [];
  let generation = 0;
  async function open(appId='123') {
    const sent = [];
    const socket = Object.assign(new EventEmitter(), {readyState:1,terminate(){this.readyState=3;},
      send:data=>sent.push(JSON.parse(data))});
    const gateway = new QQGateway({...login,appId}, {
      online:name=>names.push(name),receive:(_,m)=>received.push(m.id),
      failed:(...args)=>failures.push(args),
    }, {
      async api(path){return path==='/gateway'?{url:'wss://api.bot.qq.com/websocket/'}:
        {access_token:'ticket-'+(++generation),expires_in:7200};},
      connectSocket:()=>socket,
    });
    t.after(()=>gateway.close());
    await gateway.start(session);
    const push = frame => socket.emit('message',Buffer.from(JSON.stringify(frame)));
    push({op:10,d:{heartbeat_interval:30000}});
    return {hello:sent[0],push,close:code=>socket.emit('close',code)};
  }
  const ready={op:0,t:'READY',s:0,d:{session_id:'session-a',user:{username:'Pot'}}};
  const message=s=>({op:0,t:'GROUP_MESSAGE_CREATE',s,d:{...example,id:'event-'+s}});
  const a=await open();
  assert.equal(a.hello.op,2);
  a.push(ready);
  a.push(message(1));
  a.close(4009);
  a.push(message(2));
  const b=await open();
  assert.deepEqual(b.hello,{op:6,d:{token:'QQBot ticket-2',session_id:'session-a',seq:1}});
  b.push(message(1));
  b.push(message(2));
  b.push({op:0,t:'RESUMED',s:3,d:{}});
  b.push(message(4));
  b.push({op:7});
  assert.deepEqual(names,['Pot','Pot']);
  assert.deepEqual(received,['event-1','event-2','event-4']);
  const c=await open();
  assert.equal(c.hello.d.seq,4);
  c.push({op:0,t:'RESUMED',s:5,d:{}});
  assert.equal(names.length,3);
  c.push({op:9,d:false});
  const d=await open();
  assert.equal(d.hello.op,2);
  d.push(ready);
  d.close(1006);
  const e=await open();
  assert.equal(e.hello.d.seq,0);
  e.close(4007);
  const f=await open();
  assert.equal(f.hello.op,2);
  f.push(ready);
  f.close(1006);
  const other=await open('456');
  assert.equal(other.hello.op,2);
  other.close(4915);
  assert.equal(failures.at(-1)[1],false);
  assert.equal(failures.length,7);
});

test('admin discovers only peer IDs before consent, isolates QQ allowlists and deduplicates events', async t => {
  const dir = mkdtempSync(join(root,'tmp/qq-check-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const config = loadConfig(join(root, 'config/harness.json'));
  const models = directRouter(config);
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function() { hooks=this.hooks; hooks.online('Test'); });
  const panel = new Controller(config,join(dir,'admin.local.json'),models,false,'ws://127.0.0.1:6700');
  await panel.action('qq-connect',login);
  assert.equal(panel.snapshot().phase, 'online');
  const {peer,message} = translate('123','GROUP_MESSAGE_CREATE',example);
  hooks.receive(peer,message);
  assert.deepEqual(panel.snapshot().peers,[{kind:'group',id:'G1'}]);
  assert.equal(panel.snapshot().entries.live.length,0);
  await panel.action('qq-access',{groups:['G1'],friends:[]});
  hooks.receive(peer,message);
  hooks.receive(peer,message);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(panel.snapshot().counts,{received:1,replies:0,sent:0});
  assert.doesNotMatch(JSON.stringify(panel.snapshot())+readFileSync(join(dir,'qq-bot.local.json'),'utf8'), /private-test-secret|appSecret/);
  await panel.disconnect();
  await panel.action('qq-connect',{...login,appId:'456'});
  assert.deepEqual(panel.snapshot().qq.groups,[]);
  await panel.disconnect();
});

test('private-only mode replies to new approved DMs and never to groups, unknown users or previously received messages', async t => {
  const dir = mkdtempSync(join(root,'tmp/qq-check-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const config = loadConfig(join(root, 'config/harness.json'));
  const models = directRouter(config);
  let hooks;
  const delivered = [];
  t.mock.method(QQGateway.prototype,'start',async function() { hooks=this.hooks; hooks.online('Test'); });
  t.mock.method(QQGateway.prototype,'send',async function(reply) { delivered.push(reply.replyToId); });
  const panel = new Controller(config,join(dir,'admin.local.json'),models,false,'ws://127.0.0.1:6700',true);
  await panel.action('qq-connect',login);
  await panel.action('qq-access',{groups:['G1'],friends:[]});
  await assert.rejects(panel.action('send-mode',{enabled:true}));
  await panel.action('qq-access',{groups:['G1'],friends:['F1']});
  const pm = (id,user_openid) => {
    const {peer,message} = translate('123','C2C_MESSAGE_CREATE',{...example,id,author:{user_openid}});
    hooks.receive(peer,message);
  };
  pm('earlier','F1');
  await new Promise(resolve=>setImmediate(resolve));
  await panel.action('send-mode',{enabled:true});
  pm('earlier','F1');
  pm('stranger','F2');
  pm('new','F1');
  const {peer,message} = translate('123','GROUP_AT_MESSAGE_CREATE',example);
  hooks.receive(peer,message);
  await panel.live.flush();
  assert.deepEqual(delivered,['new']);
  assert.equal(panel.snapshot().counts.sent,1);
  assert.equal(panel.snapshot().counts.replies,1);
  assert.equal(panel.snapshot().usage.session.calls,2);
  await panel.disconnect();
  assert.equal(panel.snapshot().sending,false);
});

test('observation is independent from sending, even for mentions, positive gates, retries and overlapping lists', async t => {
  const { ModelRouter } = await import('../../bin/harness/models.js');
  const dir = mkdtempSync(join(root,'tmp/qq-check-'));
  t.after(() => rmSync(dir,{force:true,recursive:true}));
  const config = loadConfig(join(root,'config/harness.json'));
  const calls = [],sent = [];
  const models = new ModelRouter(config,'deepseek',{deepseek:{
    async complete({role, content}) {
      const data = JSON.parse(content);
      const triggers = data.triggers ?? data.messages.filter(m => data.triggerIds.includes(m.id));
      calls.push([triggers[0].text,role]);
      return { text: JSON.stringify(role === 'interest'
        ? { reply:triggers[0].text !== 'quiet', needRag:true, reason:'被点名' } : {text:'ok'}),
        usage:{input:6,cacheRead:4,cacheWrite:0,output:1,totalTokens:11,cacheReported:true} };
    },
  }});
  let hooks;
  t.mock.method(QQGateway.prototype,'start',async function() { hooks=this.hooks; hooks.online('Test'); });
  t.mock.method(QQGateway.prototype,'send',async reply=>sent.push(reply.groupId));
  const panel = new Controller(config,join(dir,'settings.json'),models,true,'ws://127.0.0.1:6700');
  await panel.action('qq-connect',login);
  const g = 'GroupToObserve';
  hooks.membership(g,true);
  assert.match(panel.snapshot().entries.log.at(-1).text,/加入群聊/);
  assert.deepEqual(panel.snapshot().peers,[{kind:'group',id:g}]);
  const push = (group_openid,id,content,at=true) => {
    const {peer,message} = translate('123',at?'GROUP_AT_MESSAGE_CREATE':'GROUP_MESSAGE_CREATE',
      {...example,group_openid,id,content,mentions:[]});
    hooks.receive(peer,message);
  };
  push(g,'discovery','111');
  assert.equal(panel.snapshot().counts.received,0);
  await assert.rejects(panel.action('qq-access',{friends:[],groups:[g],gateGroups:[g]}),/不能重复/);
  await panel.action('qq-access',{friends:[],groups:['G1'],gateGroups:[g]});
  await panel.action('send-mode',{enabled:true});
  push(g,'passive','111');
  assert.equal(hooks.allowReply('qq:123:group:'+g),false);
  assert.equal(hooks.allowReply('qq:123:group:G1'),true);
  assert.equal(hooks.allowReply('qq:123:group:other'),false);
  await panel.action('gate-mode',{enabled:true});
  await assert.rejects(panel.action('qq-access',{friends:[],groups:['G1',g]}),/过期/);
  await assert.rejects(panel.action('qq-access',{friends:[],groups:['G1',g],gateGroups:[]}),/禁止/);
  assert.equal(panel.snapshot().monitoring,true);
  hooks.scopeChanged(g,'all');
  push(g,'observe','111');
  push(g,'observe','111');
  push('G1','normal','hello');
  await panel.live.flush();
  assert.deepEqual(calls,[['111','interest'],['hello','interest'],['hello','main']]);
  assert.deepEqual(sent,['qq:123:group:G1']);
  t.mock.timers.enable({apis:['setTimeout']});
  push(g,'m2','quiet',false);
  push(g,'m3','batch',false);
  await panel.action('send-mode',{enabled:false});
  t.mock.timers.tick(15000);
  await new Promise(resolve=>setImmediate(resolve));
  const state = panel.snapshot();
  const { label } = state.observations[0];
  assert.deepEqual(state.observations,[{label,scope:'all',passed:1,skipped:1,messages:3}]);
  assert.equal(state.gateContextTokens,256000);
  assert.deepEqual(state.gateContexts.map(row=>row.messages),[3,1]);
  assert.equal(state.gateContexts[0].inputTokens,10);
  const row = state.usage.all.rows.find(r=>r.gateGroup===label);
  assert.equal(row.totalTokens,22);
  assert.equal(row.cacheRead,8);
  assert.equal(row.role,'interest');
  assert.equal(state.usage.all.totalTokens,44);
  assert.equal(state.usage.all.rows.length,3);
  assert.equal(state.monitoring,true);
  await panel.meter.flush();
  assert.doesNotMatch(readFileSync(join(dir,'token-usage.local.json'),'utf8'),/GroupToObserve|quiet|group_openid/);
  await hooks.failed('disconnect',true);
  t.mock.timers.tick(2000);
  assert.equal(panel.snapshot().monitoring,true);
  assert.deepEqual(panel.snapshot().gateContexts,state.gateContexts);
  assert.equal(panel.snapshot().sending,false);
  push(g,'m3','batch',false);
  push(g,'m4','stop',false);
  await panel.action('gate-mode',{enabled:false});
  t.mock.timers.tick(15000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,4);
  assert.deepEqual(sent,['qq:123:group:G1']);
  hooks.membership(g,false);
  assert.match(panel.snapshot().entries.log.at(-1).text,/退出群聊/);
  await panel.disconnect();
  const next = new Controller(config,join(dir,'settings.json'),models,false,'ws://127.0.0.1:6700');
  assert.deepEqual(next.snapshot().qq.gateGroups,[g]);
  assert.equal(next.snapshot().monitoring,false);
  assert.equal(next.snapshot().usage.all.rows.find(r=>r.gateGroup===label).totalTokens,22);
});
