import {modelReply} from './tool-fixtures.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep, setImmediate as tick } from 'node:timers/promises';
import { Controller } from '../../bin/admin/controller.js';
import { ModelContexts } from '../../bin/admin/model-contexts.js';
import { loadConfig } from '../../bin/harness/config.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';
import { directRouter, gate } from './role-fixtures.mjs';

const { WebSocket, WebSocketServer } = createRequire(new URL('../../bin/package.json',import.meta.url))('ws');
const config = { ...loadConfig(new URL('../../config/harness.json',import.meta.url)), directWindowMs: 0 };
const prefs = { mode:'reverse', url:'ws://127.0.0.1:6700/', groups:['22'], friends:[], token:'demo' };

function setup(t, options={}) {
  const dir=mkdtempSync(join(tmpdir(),'pot-reconnect-'));
  const panel=new Controller({config,file:join(dir,'admin.local.json'),allowSend:true,
    initialUrl:prefs.url,models:directRouter(config),...options});
  t.after(async()=>{await panel.shutdown();rmSync(dir,{recursive:true,force:true});});
  return panel;
}

async function phase(panel,expected) {
  for(let i=0;i<300 && panel.snapshot().phase!==expected;i++) await sleep(10);
  assert.equal(panel.snapshot().phase,expected);
}

test('reverse OneBot excludes a second peer during teardown and a manual disconnect invalidates recovery',async t=>{
  const panel=setup(t);
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>server.close());
  const auth='Bearer demo';
  await panel.action('connect',prefs);
  for(const manual of [false,true]){
    assert.ok(panel.accepts(auth));
    const peer=once(server,'connection');
    const socket=new WebSocket('ws://127.0.0.1:'+server.address().port);
    socket.on('message',line=>{
      const {echo}=JSON.parse(line);
      socket.send(JSON.stringify({echo,status:'ok',retcode:0,data:{user_id:88,online:true}}));
    });
    panel.attach((await peer)[0]);
    await phase(panel,'online');
    const release=Promise.withResolvers(), started=Promise.withResolvers();
    const old=panel.live, stop=old.stop.bind(old);
    const mock=t.mock.method(old,'stop',async(...args)=>{
      started.resolve();
      await release.promise;
      return stop(...args);
    });
    socket.close();
    await started.promise;
    assert.equal(panel.snapshot().phase,'retrying');
    assert.equal(panel.accepts(auth),false);
    mock.mock.restore();
    const disconnect=manual ? panel.disconnect() : undefined;
    if(manual)assert.equal(panel.snapshot().phase,'disconnecting');
    release.resolve();
    await disconnect;
    await phase(panel,manual?'idle':'waiting');
    await tick();
    assert.equal(panel.accepts(auth),!manual);
  }
});

test('OneBot handshake rejection is terminal and retryable failures accept only the original account',async t=>{
  const panel=setup(t);
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>server.close());
  const connect=async(status,user,online=true)=>{
    const peer=once(server,'connection');
    const socket=new WebSocket('ws://127.0.0.1:'+server.address().port);
    socket.on('message',line=>{
      const {echo}=JSON.parse(line);
      if(socket.readyState===1)socket.send(JSON.stringify({echo,status,retcode:0,data:{user_id:user,online}}));
    });
    panel.attach((await peer)[0]);
    return socket;
  };
  await panel.action('connect',prefs);
  await connect('failed',88);
  await phase(panel,'error');
  await panel.action('connect',prefs);
  await connect('ok',88,false);
  await phase(panel,'waiting');
  const socket=await connect('ok',88);
  await phase(panel,'online');
  await panel.action('send-mode',{enabled:true});
  socket.close();
  await phase(panel,'waiting');
  await connect('ok',77);
  await phase(panel,'error');
  assert.equal(panel.snapshot().sending,false);
  assert.match(panel.snapshot().detail,/账号已变更/);
});

for(const manual of [false,true]) test('a confirmed drawing '+(manual?'is cancelled on deliberate disconnect':'survives repeated QQ outages and uses only the restored transport'),async t=>{
  const sockets=[],sent=[],started=Promise.withResolvers(),render=Promise.withResolvers();
  let submissions=0;
  t.mock.method(QQGateway.prototype,'start',async function(){sockets.push(this);});
  t.mock.method(QQGateway.prototype,'send',async function(reply){
    sent.push([sockets.indexOf(this),reply.sequence]);
    return {id:'sent'+sent.length};
  });
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    if(r.role==='interest')return gate(true,'直接请求');
    return modelReply(JSON.parse(r.content).stage?{text:'画好了'}:
      {text:'好呀',draw:{mode:'generate',source:0,prompt:'小猫'}});
  }}});
  const panel=setup(t,{models,draw:{codex:{async generate(_,signal){
    submissions++;
    started.resolve(signal);
    return render.promise;
  }}}});
  t.mock.timers.enable({apis:['setTimeout']});
  await panel.action('qq-connect',{appId:'123',appSecret:'offline-test'});
  sockets[0].hooks.online('test');
  await panel.action('qq-access',{groups:['G'],friends:[]});
  await panel.action('send-mode',{enabled:true});
  const live=panel.live;
  live.receive({groupId:'qq:123:group:G',id:'1',userId:'u',text:'画猫',explicit:true});
  const signal=await started.promise;
  await sockets[0].hooks.failed('offline',true);
  assert.equal(signal.aborted,false);
  render.resolve(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64'));
  await tick();
  assert.deepEqual(sent,[[0,1]]);
  if(manual){
    await panel.disconnect();
    assert.equal(signal.aborted,true);
  }else{
    t.mock.timers.tick(2000);
    await sockets[1].hooks.failed('again',true);
    t.mock.timers.tick(5000);
    sockets[2].hooks.online('test');
  }
  await live.flush();
  assert.equal(submissions,1);
  assert.deepEqual(sent,manual?[[0,1]]:[[0,1],[2,2]]);
});

test('forward OneBot retries temporary HTTP failures, then stops on rejected authentication',async t=>{
  const panel=setup(t);
  const attempts=[];
  const server=createServer((req,res)=>{
    attempts.push(req.headers.authorization);
    res.writeHead(attempts.length===1 ? 503 : 401).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const body={...prefs,mode:'forward',url:'ws://127.0.0.1:'+server.address().port+'/'};
  await panel.action('save',body);
  await panel.action('connect',body);
  await phase(panel,'retrying');
  await phase(panel,'error');
  assert.match(panel.snapshot().detail,/拒绝访问/);
  assert.deepEqual(attempts,['Bearer demo','Bearer demo']);
  assert.equal(panel.accepts('Bearer demo'),false);
});

for (const keepRead of [false, true]) test(
  'retrying QQ revocation cancels drawings and ' + (keepRead ? 'retains readable history' : 'purges all room histories'),
  async t => {
    const peers = [], sent = [], started = Promise.withResolvers(), finish = Promise.withResolvers();
    t.mock.method(QQGateway.prototype, 'start', async function () { peers.push(this.hooks); });
    t.mock.method(QQGateway.prototype, 'groupName', async () => 'fixture');
    t.mock.method(QQGateway.prototype, 'groupScope', async () => 'all');
    t.mock.method(QQGateway.prototype, 'send', async reply => {
      sent.push(reply);
      return { id:'s' + sent.length };
    });
    const folder = mkdtempSync(join(tmpdir(),'pot-retry-contexts-'));
    const panel = setup(t, {
      perPeer: true, contexts: new ModelContexts(folder,7),
      draw: {codex:{async generate(_, signal) {
        started.resolve(signal);
        return finish.promise;
      }}},
    });
    t.after(()=>rmSync(folder,{recursive:true,force:true}));
    t.mock.timers.enable({apis:['setTimeout']});
    await panel.action('qq-connect', {appId:'123', appSecret:'fixture'});
    peers[0].online('fixture');
    const groupId = 'qq:123:group:G';
    const mode = (read, reply) => panel.action('qq-mode', {appId:'123',kind:'group',id:'G',read,reply});
    const push = (id,text) => peers.at(-1).receive({kind:'group',id:'G'},
      {groupId,id,userId:'alice',text,mentionedBot:true,attachments:[],timestamp:Date.now()});
    push('discover','hello');
    await mode(true,true);
    push('first','prior context');
    const host = panel.live;
    await host.flush();
    host.receive({groupId:'other',id:'isolated',userId:'bob',text:'other room'});
    push('draw','/draw a flower');
    const signal = await started.promise;
    await peers[0].failed('network',true);
    assert.equal(panel.snapshot().phase,'retrying');
    assert.equal(panel.live,undefined);
    assert.ok(panel.snapshot().revocationOnly);
    assert.equal(panel.snapshot().dialogues[0].requestedReply,true);
    await mode(keepRead,false);
    assert.ok(signal.aborted);
    assert.equal(panel.snapshot().dialogues[0].requestedReply,false);
    assert.equal(panel.snapshot().sending,false);
    await assert.rejects(mode(true,true),/撤销/);
    if (!keepRead) await assert.rejects(mode(true,false),/撤销/);
    assert.equal(host.messages.get(groupId,'first')!==undefined,keepRead);
    assert.ok(host.messages.get('other','isolated'));
    for (const map of [host.gateHistories,host.mainHistories,host.mentions.histories])
      assert.equal(map.has(groupId),keepRead);
    const disk = new ModelContexts(folder,7);
    for (const role of ['interest','main','mention'])
      assert.equal(disk.open(groupId,role).stats().retained>0,keepRead);
    t.mock.timers.tick(2000);
    await peers[1].failed('again',true);
    t.mock.timers.tick(5000);
    peers[2].online('fixture');
    assert.equal(panel.snapshot().dialogues[0].reply,false);
    assert.equal(panel.snapshot().dialogues[0].read,keepRead);
    await mode(true,true);
    finish.resolve(Buffer.from('89504e470d0a1a0a00000000','hex'));
    await panel.live.flush();
    assert.deepEqual(sent.map(r=>r.replyToId),['first','draw']);
    assert.equal(panel.live.messages.get(groupId,'first')!==undefined,keepRead);
  });

test('legacy send mode disabled while retrying cannot be restored by a saved retry callback',async t=>{
  const peers=[];
  t.mock.method(QQGateway.prototype,'start',async function(){peers.push(this.hooks);});
  const panel=setup(t);
  t.mock.timers.enable({apis:['setTimeout']});
  await panel.action('qq-connect',{appId:'123',appSecret:'fixture'});
  peers[0].online('test');
  await panel.action('qq-access',{groups:['G'],gateGroups:[],friends:[]});
  await panel.action('send-mode',{enabled:true});
  await peers[0].failed('offline',true);
  assert.equal(panel.snapshot().suspendedSending,true);
  await panel.action('send-mode',{enabled:false});
  assert.equal(panel.snapshot().suspendedSending,false);
  t.mock.timers.tick(2000);
  peers[1].online('test');
  assert.equal(panel.snapshot().sending,false);
});

test('a second connection action waits for teardown and failed commands do not poison the queue',async t=>{
  const panel=setup(t);
  await panel.action('connect',prefs);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  t.mock.method(panel.meter,'flush',async()=>{entered.resolve();await release.promise;});
  const stopped=panel.action('disconnect',{});
  await entered.promise;
  const bad=assert.rejects(panel.action('connect',{}));
  const next=panel.action('connect',prefs);
  await tick();
  const phase=panel.snapshot().phase;
  const accepts=panel.accepts('Bearer demo');
  release.resolve();
  await Promise.all([stopped,bad,next]);
  assert.equal(phase,'disconnecting');
  assert.equal(accepts,false);
  assert.equal(panel.snapshot().phase,'waiting');
});

test('saved QQ permissions can only be revoked during the first startup handshake and retry',async t=>{
  const peers=[];
  t.mock.method(QQGateway.prototype,'start',async function(){peers.push(this.hooks);});
  const dir=mkdtempSync(join(tmpdir(),'pot-saved-access-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const options={file:join(dir,'admin.local.json'),perPeer:true};
  const first=setup(t,options);
  await first.action('qq-connect',{appId:'123',appSecret:'fixture'});
  peers[0].online('name');
  peers[0].receive({kind:'group',id:'G'},{groupId:'qq:123:group:G'});
  const mode=(read,reply)=>({appId:'123',kind:'group',id:'G',read,reply});
  await first.action('qq-mode',mode(true,true));
  await first.disconnect();
  const next=setup(t,options);
  next.restore();
  assert.equal(next.snapshot().revocationOnly,true);
  await next.action('qq-mode',mode(true,false));
  await peers[1].failed('network',true);
  assert.equal(next.snapshot().revocationOnly,true);
  await assert.rejects(next.action('qq-mode',mode(true,true)));
  await next.action('qq-mode',mode(false,false));
  assert.equal(next.snapshot().dialogues[0].read,false);
  await next.disconnect();
  const last=setup(t,options);
  last.restore();
  peers.at(-1).online('name');
  assert.equal(last.snapshot().dialogues[0].read,false);
  assert.equal(last.snapshot().sending,false);
});

test('manual disconnect waits for an overtaken retry cleanup and suppresses its callback',async t=>{
  const panel=setup(t);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let resumed=false,done=false;
  const flush=t.mock.method(panel.meter,'flush',async()=>{});
  flush.mock.mockImplementationOnce(async()=>{entered.resolve();await release.promise;});
  const retry=panel.disconnect('lost',()=>{resumed=true;});
  await entered.promise;
  const manual=panel.action('disconnect',{}).then(()=>{done=true;});
  await tick();
  const early=done;
  release.resolve();
  await Promise.all([retry,manual]);
  assert.equal(early,false);
  assert.equal(resumed,false);
  assert.equal(panel.snapshot().phase,'idle');
});

test('shutdown rejects a queued connection before it can start',async t=>{
  const panel=setup(t);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  t.mock.method(panel.meter,'flush',async()=>{entered.resolve();await release.promise;});
  const stopping=panel.action('disconnect',{});
  await entered.promise;
  const queued=assert.rejects(panel.action('connect',prefs),/服务正在关闭/);
  const closed=panel.shutdown();
  release.resolve();
  await Promise.all([stopping,queued,closed]);
  assert.equal(panel.snapshot().phase,'idle');
});

test('real OneBot recall aborts inference, marks the archive and removes evidence across restart',{timeout:8000},async t=>{
  const folder=mkdtempSync(join(tmpdir(),'pot-recall-'));
  const contexts=new ModelContexts(folder,7);
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const sent=[],calls=[];
  const models=new ModelRouter(config,'deepseek',{deepseek:{async complete(r){
    calls.push(r.content);
    if(r.role==='interest')return gate(true,'直接请求');
    if(r.role==='mention')return {text:'{"summary":"","sourceIndexes":[]}'};
    if(r.content.includes('private-fixture')){
      started.resolve(r.signal);
      await pending.promise;
    }
    return {text:'{"text":"ok"}'};
  }}});
  const panel=setup(t,{models,contexts});
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(()=>{pending.resolve();server.close();rmSync(folder,{force:true,recursive:true});});
  await panel.action('connect',prefs);
  const peer=once(server,'connection');
  const ws=new WebSocket('ws://127.0.0.1:'+server.address().port);
  ws.on('message',raw=>{
    const {echo,action}=JSON.parse(raw);
    if(action==='send_group_msg')sent.push(action);
    ws.send(JSON.stringify({echo,status:'ok',retcode:0,data:{user_id:88,online:true,message_id:99}}));
  });
  panel.attach((await peer)[0]);
  await phase(panel,'online');
  await panel.action('send-mode',{enabled:true});
  const send=fields=>ws.send(JSON.stringify({time:Math.floor(Date.now()/1000),self_id:88,user_id:6,group_id:22,...fields}));
  const ask=(message_id,text)=>send({message_id,post_type:'message',message_type:'group',
    message:[{type:'at',data:{qq:88}},{type:'text',data:{text}}]});
  const recall=message_id=>send({message_id,post_type:'notice',notice_type:'group_recall',operator_id:6});
  ask(123,'private-fixture');
  const signal=await started.promise;
  const aborted=once(signal,'abort');
  recall(123);
  await aborted;
  pending.resolve();
  await panel.live.flush();
  const group='ob11:88:group:22';
  assert.equal(panel.live.messages.get(group,'123'),undefined);
  const query={group:panel.snapshot().archiveGroups[0].key};
  const archived=panel.groupMessages(query).items;
  assert.deepEqual(archived.map(m=>[m.text,m.withdrawn]),[['private-fixture',true]]);
  await contexts.flush();
  const restored=new ModelContexts(folder,7);
  for (const role of ['main','interest','mention'])
    assert.doesNotMatch(JSON.stringify(restored.open(group,role).snapshot()),/private-fixture/);
  calls.length=0;
  recall(128);
  ask(128,'private-fixture');
  ask(123,'private-fixture');
  ask(129,'normal');
  for(let i=0;i<100 && sent.length===0;i++)await sleep(10);
  await panel.live.flush();
  assert.equal(sent.length,1);
  assert.doesNotMatch(JSON.stringify(calls),/private-fixture/);
  await panel.action('disconnect',{});
});
