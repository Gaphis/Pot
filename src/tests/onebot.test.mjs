import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decode, encode, settings } from '../../bin/plugin/onebot11/codec.js';
import { OneBot } from '../../bin/plugin/onebot11/index.js';
import { EventEmitter } from 'node:events';
import { InMemoryMessages } from '../../bin/harness/services.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { WebSocketServer } = createRequire(root + 'bin/package.json')('ws');
const config = { url: 'ws://127.0.0.1:6700/', selfId: '900', friends: ['5'], groups: ['3'] };
const text = value => ({ type: 'text', data: { text: value } });
const at = qq => ({ type: 'at', data: { qq } });
const group = (message, fields = {}) => ({
  time: 123456, self_id: 900, post_type: 'message', message_type: 'group',
  group_id: 3, user_id: 5, message_id: -6, message, ...fields,
});

test('only selected accounts, groups and direct friends can reach the host', () => {
  assert.equal(settings.safeParse({ ...config, groups: [], friends: [] }).success, false);
  for (const url of ['ws://example.com', 'wss://example.com?access_token=x', 'http://localhost']) {
    assert.equal(settings.safeParse({ ...config, url }).success, false);
  }
  for (const fields of [
    { post_type: 'notice' }, { post_type: 'message_sent' }, { group_id: 4 },
    { self_id: 9 }, { sub_type: 'anonymous' }, { user_id: 1, message_type: 'private', sub_type: 'friend' },
    { message_type: 'private', sub_type: 'group' },
  ]) assert.equal(decode(config, group([text('no')], fields)), undefined);
  const msg = decode(config, group('hello', { message_type: 'private', sub_type: 'friend' }));
  assert.equal(msg.groupId, 'ob11:900:private:5');
  assert.equal(msg.explicit, true);
  assert.equal(decode(config, group('echo', { user_id: 900 })).isSelf, true);
  assert.equal(decode(config, group('[CQ:at,qq=900]test')), undefined);
});

test('structured mentions, replies, opaque attachments and text-only output', () => {
  const m = decode(config, group([at('900'), text('hi'), { type: 'reply', data: { id: '22' } },
    { type: 'image', data: { url: 'private-media-url' } }]));
  assert.equal(m.groupId, 'ob11:900:group:3');
  assert.equal(m.mentionedBot, true);
  assert.equal(m.timestamp, 123456000);
  assert.equal(m.replyToId, '22');
  assert.deepEqual(m.attachments, [{ id: '-6.3', kind: 'image' }]);
  assert.doesNotMatch(JSON.stringify(m), /private-media-url/);
  assert.equal(decode(config, group([at('all'), at(5), text('@900')])).mentionedBot, false);
  const reply = { groupId: m.groupId, replyToId: m.id, segments: [{ type: 'text', text: '[CQ:at,qq=all]' }] };
  assert.deepEqual(encode(config, reply), {
    action: 'send_group_msg',
    params: { group_id: 3, message: [{ type: 'reply', data: { id: '-6' } }, text('[CQ:at,qq=all]')] },
  });
  assert.throws(() => encode(config, { ...reply, groupId: 'ob11:900:group:4' }));
  assert.throws(() => encode(config, { ...reply, segments: [{ type: 'asset' }] }));
  const data=Buffer.from('89504e470d0a1a0a00000000','hex');
  const drawing=encode(config,{...reply,segments:[{type:'image',data}]});
  assert.deepEqual(drawing.params.message.map(r=>r.type),['reply','image']);
  assert.equal(drawing.params.message[1].data.file,'base64://'+data.toString('base64'));
});

test('independent OneBot deliveries match out-of-order echoes and fail pending sends on close',async()=>{
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach({...config,groups:['3','4','6']},socket,()=>assert.fail('not inbound'));
  const send=id=>bot.send({groupId:'ob11:900:group:'+id,replyToId:'m',segments:[{type:'text',text:'hello'}]},
    new AbortController().signal);
  const a=send(3), b=send(4), c=send(6);
  socket.emit('message',JSON.stringify({echo:frames[1].echo,status:'ok',retcode:0,data:{message_id:-88}}));
  assert.deepEqual(await b,{id:'-88'});
  const failed=Promise.all([a,c].map(p=>assert.rejects(p,{code:'ONEBOT_DISCONNECTED'})));
  socket.emit('close');
  await failed;
});

test('bounded message store evicts old IDs, preserves group order and respects cutoffs across wraparound', () => {
  const store = new InMemoryMessages(3);
  for (const id of ['1', '2', '3', '4', '5']) store.append({ id, groupId: 'a' });
  store.append({ id: '2', groupId: 'b' });
  assert.equal(store.get('a', '2'), undefined);
  assert.equal(store.get('b', '2').id, '2');
  assert.equal(store.get('a', '5').id, '5');
  assert.deepEqual(store.recent('a', '2', 5), []);
  assert.deepEqual(store.recent('a', '4', 8).map(m => m.id), ['3', '4']);
  assert.deepEqual(store.recent('a', '5', 2).map(m => m.id), ['4', '5']);
  assert.equal(store.append({ id: '4', groupId: 'a' }), false);
});

async function openPeer(t, send) {
  const dir = mkdtempSync(root + 'tmp/onebot-test-');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const path = dir + '/peer.json';
  writeFileSync(path, JSON.stringify({ ...config, url: 'ws://127.0.0.1:' + server.address().port + '/' }));
  const {personaFile, ...defaults} = JSON.parse(readFileSync(root+'config/harness.defaults.json','utf8'));
  const harness = dir + '/harness.json';
  writeFileSync(harness,JSON.stringify({...defaults,persona:'OneBot transport fixture',directWindowMs:0}));
  const args = ['bin/harness/cli.js', '--config', harness, '--onebot', path];
  if (send) args.push('--onebot-send', '--enable-deepseek');
  const connected = once(server, 'connection');
  const proc = spawn(process.execPath, args, { cwd: root, timeout: 8000,
    env: { ...process.env, NODE_OPTIONS: '--import=' + new URL('./offline-http.mjs',import.meta.url).href,
      ONEBOT_ACCESS_TOKEN: 'fake-key', OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '' } });
  const closed = once(proc, 'close');
  t.after(() => {
    proc.kill('SIGKILL');
    for (const ws of server.clients) ws.terminate();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const [socket, request] = await Promise.race([
    connected, closed.then(() => { throw new Error('Host exited before connecting'); }),
  ]);
  assert.equal(request.headers.authorization, 'Bearer fake-key');
  assert.equal(request.url, '/');
  const actions = [];
  socket.on('message', buf => {
    const action = JSON.parse(buf.toString());
    actions.push(action);
    socket.send(JSON.stringify({ echo: 'unrelated', status: 'failed', retcode: 100 }));
    const fail = action.params.message[0].data.id === '-7';
    socket.send(JSON.stringify({ echo: action.echo, status: fail ? 'failed' : 'ok', retcode: fail ? 100 : 0 }));
  });
  async function next(type, state) {
    for (;;) {
      const { value } = await lines.next();
      assert.ok(value, 'End of output before ' + type);
      assert.doesNotMatch(value, /fake-key/);
      const e = JSON.parse(value);
      if (e.type === type && (!state || e.state === state)) return e;
    }
  }
  assert.equal((await next('onebot')).send, send);
  return { actions, socket, server, next, closed, proc, push: event => socket.send(JSON.stringify(event)) };
}

test('OneBot CLI only receives by default and sends no actions', { timeout: 10000 }, async t => {
  const peer = await openPeer(t, false);
  peer.socket.send('not json');
  peer.push(group([at(900), text('测试')]));
  assert.equal((await peer.next('received')).id, '-6');
  peer.proc.kill('SIGTERM');
  assert.equal((await peer.closed)[0], 0);
  assert.equal(peer.actions.length, 0);
});

test('local WebSocket reuses one connection, correlates echoes and does not retry failed sends', { timeout: 10000 }, async t => {
  const peer = await openPeer(t, true);
  peer.push(group([at(900), text('ignore')], { self_id: 91 }));
  peer.push(group([at(900), text('echo')], { user_id: 900, message_id: -5 }));
  peer.push(group([at(900), text('你好')]));
  peer.push(group([at(900), text('dup')]));
  assert.equal((await peer.next('task', 'completed')).outcome, 'replied');
  peer.push(group([at(900), text('fail')], { message_id: -7 }));
  assert.equal((await peer.next('task', 'failed')).error, 'ONEBOT_SEND');
  peer.push(group('private', { message_type: 'private', sub_type: 'friend', message_id: -8 }));
  await peer.next('task', 'completed');
  assert.deepEqual(peer.actions.map(a => a.action), ['send_group_msg', 'send_group_msg', 'send_private_msg']);
  assert.equal(peer.actions[0].params.message[1].data.text, 'PI 你好');
  assert.equal(peer.actions[2].params.user_id, 5);
  const reconnect = once(peer.server,'connection');
  peer.socket.close();
  assert.equal((await peer.next('onebot')).connected,false);
  const [again, request] = await reconnect;
  assert.equal(request.headers.authorization,'Bearer fake-key');
  assert.equal((await peer.next('onebot')).connected,true);
  const frames = [];
  again.on('message',data=>{
    const frame=JSON.parse(data);
    frames.push(frame);
    again.send(JSON.stringify({echo:frame.echo,status:'ok',retcode:0}));
  });
  again.send(JSON.stringify(group([at(900),text('duplicate')],{message_id:-7})));
  again.send(JSON.stringify(group([at(900),text('after')],{message_id:-9})));
  await peer.next('task','completed');
  assert.deepEqual(frames.map(f=>f.params.message[0].data.id),['-9']);
  peer.proc.kill('SIGTERM');
  // The earlier failed delivery still controls the CLI's exit status.
  assert.equal((await peer.closed)[0], 1);
});

test('OneBot dispatches only authorized group and private recalls, then detects missing pongs',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const notices=[];
  let pings=0,closed=0;
  const socket=Object.assign(new EventEmitter(),{readyState:1,ping(){pings++;},terminate(){closed++;this.emit('close');}});
  OneBot.attach(config,socket,()=>assert.fail('not a message'),undefined,(...v)=>notices.push(v));
  const notice=fields=>socket.emit('message',JSON.stringify({
    post_type:'notice',self_id:900,group_id:3,user_id:5,message_id:-13,notice_type:'group_recall',...fields,
  }));
  notice({self_id:1});
  notice({group_id:4});
  notice({notice_type:'friend_recall',user_id:1});
  notice({notice_type:'invalid'});
  notice({});
  notice({notice_type:'friend_recall',group_id:undefined});
  assert.deepEqual(notices,[['ob11:900:group:3','-13','5'],['ob11:900:private:5','-13','5']]);
  t.mock.timers.tick(30000);
  socket.emit('pong');
  t.mock.timers.tick(30000);
  t.mock.timers.tick(30000);
  assert.equal(closed,0);
  t.mock.timers.tick(30000);
  assert.equal(closed,1);
  t.mock.timers.tick(30000);
  assert.equal(pings,3);
});

test('OneBot allows 25 seconds for inline image ACKs, keeps the text deadline and never retries',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const frames=[];
  const socket=Object.assign(new EventEmitter(),{readyState:1,send(line){frames.push(JSON.parse(line));}});
  const bot=OneBot.attach(config,socket,()=>assert.fail('not inbound'));
  t.after(()=>socket.emit('close'));
  const send=segment=>bot.send({groupId:'ob11:900:group:3',replyToId:'1',segments:[segment]},new AbortController().signal);
  const picture={type:'image',data:Buffer.alloc(4*1024*1024)};
  const textTimeout=assert.rejects(send({type:'text',text:'test'}),{code:'ONEBOT_TIMEOUT'});
  const delayed=send(picture);
  const imageTimeout=assert.rejects(send(picture),{code:'ONEBOT_TIMEOUT'});
  t.mock.timers.tick(10000);
  await textTimeout;
  assert.ok(frames[1].params.message[1].data.file.length>5*1024*1024);
  t.mock.timers.tick(14999);
  socket.emit('message',JSON.stringify({echo:frames[1].echo,status:'ok',retcode:0,data:{message_id:23}}));
  assert.deepEqual(await delayed,{id:'23'});
  t.mock.timers.tick(1);
  await imageTimeout;
  assert.equal(frames.length,3);
  socket.send=()=>{throw new Error('socket closed during send');};
  await assert.rejects(send(picture),{code:'ONEBOT_SEND'});
  assert.equal(bot.pending.size,0);
});
