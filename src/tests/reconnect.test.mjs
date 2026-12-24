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
import { loadConfig } from '../../bin/harness/config.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';
import { directRouter, gate } from './role-fixtures.mjs';

const { WebSocket, WebSocketServer } = createRequire(new URL('../../bin/package.json',import.meta.url))('ws');
const config = loadConfig(new URL('../../config/harness.json',import.meta.url));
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
    if(manual)await panel.disconnect();
    release.resolve();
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
    return {text:JSON.stringify(JSON.parse(r.content).stage?{text:'画好了'}:
      {text:'好呀',draw:{mode:'generate',source:0,prompt:'小猫'}})};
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
