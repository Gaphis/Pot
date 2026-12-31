import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QQLoginStore } from '../../bin/admin/qq-login.js';
import { QQGateway } from '../../bin/plugin/qq/gateway.js';
import { Controller } from '../../bin/admin/controller.js';
import { loadConfig } from '../../bin/harness/config.js';
import { directRouter } from './role-fixtures.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const first = { appId: '20001', appSecret: 'fake-private-key-for-test-only' };
const second = { appId: '20002', appSecret: 'second-fake-private-key' };
const config = loadConfig(join(root, 'config/harness.json'));

function setup(t, { allowSend = false, privateOnly = true } = {}) {
  const dir = mkdtempSync(join(root, 'tmp/login-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'qq-login.local.json');
  const store = new QQLoginStore(dir);
  const connections = [];
  t.mock.method(QQGateway.prototype, 'start', async function() {
    connections.push({ login: this.account, hooks: this.hooks });
  });
  const panel = (router=directRouter(config)) => new Controller(config, join(dir, 'admin.local.json'),
    router, allowSend, 'ws://127.0.0.1:6700/', privateOnly);
  return { dir, file, store, connections, panel };
}

test('credential ciphertext survives a cold start; credentials never enter UI state; sending stays off', async t => {
  const { file, store, panel, connections } = setup(t);
  const a = panel();
  a.restore();
  assert.equal(connections.length, 0);
  await a.action('qq-connect', first);
  assert.equal(store.exists, false);
  connections[0].hooks.online('test');
  await a.action('qq-access', { groups: [], friends: ['F1'] });
  await a.action('send-mode', { enabled: true });
  const bytes = readFileSync(file, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(bytes)).sort(), ['autoConnect', 'scheme', 'sealed', 'version']);
  assert.doesNotMatch(bytes, /"appSecret"|fake-private-key|"F1"/);
  assert.doesNotMatch(JSON.stringify(a.snapshot()), /appSecret|fake-private-key/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  await a.disconnect(); // Process shutdown, not a deliberate pause.
  const b = panel();
  b.restore();
  assert.deepEqual(connections[1].login, first);
  connections[1].hooks.online('test');
  assert.equal(b.snapshot().phase, 'online');
  assert.equal(b.snapshot().sending, false);
  assert.deepEqual(b.snapshot().qq.friends, ['F1']);
  assert.equal(readFileSync(file, 'utf8'), bytes);
  await b.action('disconnect', {});
  assert.equal(b.snapshot().saved.autoConnect, false);
  const c = panel();
  c.restore();
  assert.equal(c.snapshot().phase, 'idle');
  assert.equal(connections.length, 2);
  await c.action('qq-resume', {});
  connections[2].hooks.online('test');
  assert.equal(store.load().autoConnect, true);
  await c.action('qq-forget', {});
  assert.equal(c.snapshot().phase, 'idle');
  assert.equal(existsSync(file), false);
  assert.deepEqual(c.snapshot().qq.friends, ['F1']);
  await assert.rejects(c.action('qq-resume', {}));
});

test('rebind commits credentials only after READY and a failed attempt preserves the previous account', async t => {
  const { file, store, panel, connections } = setup(t);
  store.save(first);
  const a = panel();
  a.restore();
  connections.at(-1).hooks.online('A');
  await a.action('qq-access', { groups: ['G1'], friends: ['F1'] });
  await a.action('disconnect', {});
  const before = readFileSync(file, 'utf8');
  await a.action('qq-connect', second);
  const stale = connections.at(-1).hooks;
  const stopped=stale.failed('invalid credentials', false);
  assert.equal(a.snapshot().phase,'disconnecting');
  await stopped;
  assert.equal(a.snapshot().phase, 'error');
  stale.online('ignored');
  assert.equal(readFileSync(file, 'utf8'), before);
  await a.action('qq-connect', second);
  connections.at(-1).hooks.online('B');
  assert.deepEqual(store.load().login, second);
  assert.deepEqual(a.snapshot().qq, { appId: second.appId, groups: [], friends: [], gateGroups: [] });
  await a.disconnect();
});

test('damaged local file fails closed and can be cleared without losing the console', async t => {
  const { panel, connections, file } = setup(t);
  writeFileSync(file, 'broken fake-private-key-for-test-only');
  const a = panel();
  a.restore();
  assert.equal(a.snapshot().phase,'error');
  assert.equal(a.snapshot().saved.exists, true);
  assert.doesNotMatch(JSON.stringify(a.snapshot()), /fake-private-key/);
  assert.equal(connections.length, 0);
  await a.action('qq-forget', {});
  assert.equal(existsSync(file), false);
});

test('storage failure keeps the online session but reports the failure without leaking secrets', async t => {
  const { panel, connections } = setup(t);
  t.mock.method(QQLoginStore.prototype, 'save', () => { throw new Error(first.appSecret); });
  const a = panel();
  await a.action('qq-connect', first);
  connections.at(-1).hooks.online('A');
  assert.equal(a.snapshot().phase, 'online');
  assert.equal(a.snapshot().saved.exists, false);
  assert.match(a.snapshot().saved.warning,/无法保存/);
  assert.doesNotMatch(JSON.stringify(a.snapshot()), /fake-private-key/);
  await a.disconnect();
});

test('short outages restore only already-authorized private replies; explicit disconnect cancels retries', async t => {
  const { panel, connections } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = panel();
  await a.action('qq-connect',first);
  connections[0].hooks.online('A');
  await a.action('qq-access', { groups: [], friends: ['F1'] });
  await a.action('send-mode', { enabled: true });
  await connections[0].hooks.failed('offline', true);
  assert.equal(a.snapshot().phase, 'retrying');
  assert.equal(a.snapshot().sending, false);
  t.mock.timers.tick(1999);
  assert.equal(connections.length,1);
  t.mock.timers.tick(1);
  assert.equal(connections.length,2);
  connections[1].hooks.online('A');
  assert.equal(a.snapshot().sending,true);
  connections[1].hooks.failed('offline',true);
  await a.action('disconnect',{});
  t.mock.timers.tick(120000);
  assert.equal(connections.length,2);
  assert.equal(a.snapshot().phase,'idle');
});

test('bad credentials stop immediately while network failures keep retrying at a bounded interval', async t => {
  const { panel, connections } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = panel();
  await a.action('qq-connect',first);
  await connections[0].hooks.failed('invalid', false);
  t.mock.timers.tick(120000);
  assert.equal(connections.length, 1);
  await a.action('qq-connect',first);
  for (const seconds of [2,5,10,30,60,120,240,300,300,300]) {
    const before = connections.length;
    await connections.at(-1).hooks.failed('offline', true);
    assert.equal(a.snapshot().phase,'retrying');
    t.mock.timers.tick(seconds*700);
    assert.equal(connections.length,before);
    t.mock.timers.tick(seconds*300);
    assert.equal(connections.length,before+1);
  }
  connections.at(-1).hooks.failed('offline', true);
  await a.disconnect();
  t.mock.timers.tick(600000);
  assert.equal(connections.length,12);
  assert.equal(a.snapshot().phase,'idle');
});

test('a transient first-handshake failure keeps the new credential in memory until READY', async t => {
  const { panel, store, connections } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = panel();
  await a.action('qq-connect', first);
  await connections[0].hooks.failed('gateway unavailable', true);
  assert.equal(a.snapshot().phase, 'retrying');
  assert.equal(store.exists, false);
  t.mock.timers.tick(2000);
  assert.deepEqual(connections[1].login, first);
  connections[1].hooks.online('A');
  assert.deepEqual(store.load().login, first);
  await a.disconnect();
});

test('confirmed QQ delivery survives a network retry for groups and DMs, without resending history', async t => {
  const { panel, connections, dir } = setup(t, { allowSend: true, privateOnly: false });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  t.mock.method(QQGateway.prototype, 'send', async reply => sent.push([reply.groupId, reply.replyToId]));
  const bot = panel();
  await bot.action('qq-connect', first);
  connections[0].hooks.online('A');
  await bot.action('qq-access', { groups: ['G'], friends: ['F'] });
  const receive = (kind, id, peer) => connections.at(-1).hooks.receive({ kind, id: peer }, {
    groupId: ['qq', first.appId, kind, peer].join(':'), userId: 'F', id, text: 'test',
    mentionedBot: kind === 'group', explicit: kind === 'friend',
  });
  receive('group', 'old', 'G');
  await new Promise(resolve => setImmediate(resolve));
  await bot.action('send-mode', { enabled: true });
  receive('group', 'm1', 'G');
  receive('group', 'other', 'outside');
  await bot.live.flush();
  await connections[0].hooks.failed('network', true);
  t.mock.timers.tick(2000);
  await connections[1].hooks.failed('network', true);
  t.mock.timers.tick(5000);
  connections[2].hooks.online('A');
  assert.equal(bot.snapshot().sending, true);
  receive('group', 'm1', 'G');
  receive('group', 'm2', 'G');
  receive('friend', 'm3', 'F');
  await bot.live.flush();
  // A private text can finish ahead of the group's gate after reconnect.
  assert.deepEqual(sent.filter(([room])=>room==='qq:20001:group:G').map(([,id])=>id),['m1','m2']);
  assert.deepEqual(sent.filter(([room])=>room==='qq:20001:friend:F').map(([,id])=>id),['m3']);
  assert.equal(sent.length,3);
  assert.deepEqual(bot.snapshot().counts, { received: 4, replies: 3, sent: 3 });
  await bot.action('send-mode', { enabled: false });
  await connections[2].hooks.failed('network', true);
  t.mock.timers.tick(10000);
  connections[3].hooks.online('A');
  assert.equal(bot.snapshot().sending, false);
  await bot.disconnect();
  const traces=JSON.parse(readFileSync(join(dir,'turns.local.json'),'utf8'));
  assert.equal(traces.filter(row=>row.delivery==='result').length,3);
});

test('QQ status measures time since READY, including a new READY after network reconnect',async t=>{
  const {panel,connections}=setup(t,{allowSend:true,privateOnly:false});
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
  const sent=[];
  t.mock.method(QQGateway.prototype,'send',async reply=>{sent.push(reply.segments[0].text);});
  const bot=panel();
  t.after(()=>bot.disconnect());
  const status=async id=>{
    connections.at(-1).hooks.receive({kind:'friend',id:'F'},{
      id,groupId:'qq:20001:friend:F',userId:'F',text:'/status',attachments:[],explicit:true,
    });
    await bot.live.flush();
  };
  await bot.action('qq-connect',first);
  t.mock.timers.tick(5000);
  connections[0].hooks.online('A');
  t.mock.timers.tick(45000);
  await bot.action('qq-access',{groups:[],friends:['F']});
  await bot.action('send-mode',{enabled:true});
  t.mock.timers.tick(20000);
  await status('s1');
  await connections[0].hooks.failed('network',true);
  t.mock.timers.tick(2000);
  connections[1].hooks.online('A');
  t.mock.timers.tick(3000);
  await status('s2');
  assert.deepEqual(sent,['在线时长 00:01:05\n状态 可用','在线时长 00:00:03\n状态 可用']);
  assert.equal(bot.snapshot().usage.session.calls,0);
});

test('QQ only accepts /tool in a conversation with an active reply grant',async t=>{
  const {panel,connections}=setup(t,{allowSend:true,privateOnly:false});
  const sent=[];
  t.mock.method(QQGateway.prototype,'send',async reply=>{sent.push(reply);});
  const bot=panel();
  t.after(()=>bot.shutdown());
  await bot.action('qq-connect',first);
  const {hooks}=connections[0];
  hooks.online('A');
  await bot.action('qq-access',{groups:['G'],friends:['F']});
  const ask=(kind,id,peer)=>hooks.receive({kind,id:peer},{
    groupId:['qq',first.appId,kind,peer].join(':'),userId:'F',id,text:'/tool',
    mentionedBot:kind==='group',explicit:kind==='friend',
  });
  ask('group','off','G');
  await bot.action('send-mode',{enabled:true});
  ask('group','outside','outside');
  ask('group','one','G');
  ask('group','one','G');
  ask('friend','two','F');
  await bot.live.flush();
  assert.deepEqual(sent.map(r=>r.replyToId).sort(),['one','two']);
  for(const reply of sent){
    assert.match(reply.segments[0].text,/当前会话/);
    assert.equal(reply.segments[0].text.includes('群内 @ 回复'),reply.replyToId==='one');
  }
  assert.equal(bot.snapshot().usage.session.calls,0);
});

test('local commands retain reply grants while models are offline but cannot bypass revocation',async t=>{
  const {panel,connections}=setup(t,{allowSend:true,privateOnly:false});
  const sent=[];
  t.mock.method(QQGateway.prototype,'send',async reply=>{sent.push(reply);});
  const router=directRouter(config);
  const bot=panel(router);
  t.after(()=>bot.shutdown());
  await bot.action('qq-connect',first);
  const {hooks}=connections[0];
  hooks.online('A');
  await bot.action('qq-access',{groups:['G'],friends:[]});
  await bot.action('send-mode',{enabled:true});
  Object.defineProperty(router,'ready',{get:()=>false});
  bot.bridgeStatus(false);
  const ask=(text,id=text)=>hooks.receive({kind:'group',id:'G'},{
    groupId:'qq:'+first.appId+':group:G',userId:'F',id,text,mentionedBot:true,
  });
  for (const name of ['/status','/tasks','/help','/tool','/model','/draw test']) ask(name);
  await bot.live.flush();
  assert.deepEqual(sent.map(r=>r.replyToId).sort(),['/help','/status','/tasks','/tool']);
  assert.match(sent.find(r=>r.replyToId==='/status').segments[0].text,/不可用/);
  await bot.action('send-mode',{enabled:false});
  ask('/help','revoked');
  await bot.live.flush();
  assert.equal(sent.length,4);
  assert.equal(bot.snapshot().usage.session.calls,0);
});
