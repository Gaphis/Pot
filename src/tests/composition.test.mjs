import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { ConversationAccess } from '../../bin/admin/transport/access.js';
import { Connection } from '../../bin/admin/transport/lifecycle.js';
import { AdminEvents } from '../../bin/admin/events.js';
import { Controller, InputError } from '../../bin/admin/controller.js';
import { Conversations } from '../../bin/harness/chat/conversations.js';
import { ImagePreparation } from '../../bin/harness/chat/image-preparation.js';
import { messageSchema } from '../../bin/harness/contracts.js';
import { ModelExecutor } from '../../bin/harness/models/executor.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { loadConfig } from '../../bin/harness/config.js';
import { registerChannel } from '../../bin/shared/channel.js';
import { Harness } from '../../bin/harness/harness.js';
import { directRouter } from './role-fixtures.mjs';

const cfg = loadConfig(new URL('../../config/harness.json', import.meta.url));
const room = 'qq:123:group:G';
const msg = (id, extra = {}) =>
  messageSchema.parse({ id, groupId: room, userId: 'member', text: 'hello', ...extra });

function workspace(t) {
  const folder = mkdtempSync(join(tmpdir(), 'pot-components-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

test('a registered channel can continue a quoted conversation after reconnect and withdraw its descendants',async t=>{
  const common={voice:false,maskSender:true,resolveQuotes:true};
  registerChannel('fixture',{
    room:{...common,scopeKind:'group',repeat:false},
    peer:{...common,scopeKind:'private',repeat:false},
  });
  const config={...cfg,directWindowMs:0,tools:{disabled:[],byGroup:{},byModel:{},providers:{}}};
  const groupId='fixture:bot:room:1',direct='fixture:bot:peer:1';
  const sent=[];
  const ports={models:directRouter(config),output:{async send(reply){
    sent.push(reply);
    return {id:'bot-'+sent.length};
  }}};
  const first=new Harness(config,ports);
  first.receive(msg('one',{groupId,scopeKind:'group',mentionedBot:true}));
  first.receive(msg('one',{groupId:direct,scopeKind:'private',explicit:true}));
  await first.flush();
  assert.deepEqual(new Set(sent.map(r=>r.groupId)),new Set([groupId,direct]));
  const parent=first.messages.recent(groupId,'bot-'+(sent.findIndex(r=>r.groupId===groupId)+1),1)[0];
  assert.ok(parent.isSelf);
  await first.stop(true);
  const second=new Harness(config,{...ports,messages:first.messages});
  t.after(()=>second.stop());
  second.receive(msg('two',{groupId,scopeKind:'group',replyToId:parent.id}));
  assert.equal(second.messages.get(groupId,'two').repliesToBot,true);
  await second.flush();
  assert.equal(sent.length,3);
  second.withdraw(groupId,parent.id);
  assert.equal(second.messages.get(groupId,'two'),undefined);
  assert.ok(second.messages.get(direct,'one'));
});

test('a managed QQ departure revokes only that room on disk until explicitly reauthorized',t=>{
  const file=join(workspace(t),'qq-bot.local.json');
  function open() {
    const access=new ConversationAccess(file,{perPeer:true,allowSend:true,privateOnly:false,ready:()=>true,changed(){}});
    access.connect({groupScope:async()=>'unknown',groupName:async()=>undefined},'123');
    return access;
  }
  const mode=(access,id)=>access.setMode({kind:'group',appId:'123',id,read:true,reply:true});
  const access=open();
  for (const id of ['G','H']) { access.discover({kind:'group',id});mode(access,id); }
  access.membership('G',false);
  access.membership('G',true);
  assert.equal(access.canRead('qq:123:group:G'),false);
  const next=open();
  next.membership('G',true);
  assert.equal(next.canRead('qq:123:group:G'),false);
  assert.equal(next.allowedReply('qq:123:group:G'),false);
  assert.equal(next.allowedReply('qq:123:group:H'),true);
  mode(next,'G');
  assert.equal(open().allowedReply('qq:123:group:G'),true);
});

test('per-message permission checks use the indexed policy and remain sensitive to readiness, edits, membership and account switches', (t) => {
  let ready = true;
  const access = new ConversationAccess(join(workspace(t), 'qq-bot.local.json'), {
    perPeer: true,
    allowSend: true,
    privateOnly: false,
    ready: () => ready,
    changed: () => {},
  });
  const gateway = { groupScope: async () => 'unknown', groupName: async () => undefined };
  access.connect(gateway, '123');
  const peer = { kind: 'group', id: 'G' };
  access.discover(peer);
  const mode = (read, reply) => access.setMode({ ...peer, appId: '123', read, reply });
  mode(true, true);
  const label = access.dialogues()[0].scope;
  const spy = t.mock.method(access, 'dialogues');
  assert.equal(access.allowedReply(room), true);
  assert.equal(access.gateOnly(room), false);
  ready = false;
  assert.equal(access.allowedReply(room), false);
  assert.equal(access.replyGranted(room), true);
  assert.equal(access.gateOnly(room), false);
  ready = true;
  assert.equal(access.allowedReply(room), true);
  mode(true, false);
  assert.equal(access.replyGranted(room), false);
  assert.equal(access.gateOnly(room), true);
  ready = false;
  assert.equal(access.gateOnly(room), true);
  assert.equal(access.replyGranted(room), false);
  ready = true;
  mode(true, true);
  access.membership('G', false);
  assert.equal(access.allowedReply(room), false);
  assert.equal(access.canRead(room), false);
  mode(true, true);
  assert.equal(access.allowedReply(room), true);
  assert.equal(spy.mock.callCount(), 0);
  assert.equal(access.dialogues()[0].scope, label);
  access.disconnect();
  assert.equal(access.canRead(room), false);
  access.connect(gateway, '456');
  assert.equal(access.knownGroups().length, 0);
  assert.throws(() => mode(true, true), InputError);
});

test('delayed QQ metadata cannot rename a new connection with the same group ID', async (t) => {
  const access = new ConversationAccess(join(workspace(t), 'config.json'), {
    perPeer: true,
    allowSend: true,
    privateOnly: false,
    ready: () => true,
    changed: () => {},
  });
  const delayed = Promise.withResolvers();
  access.connect({ groupName: () => delayed.promise }, '123');
  access.discover({ id: 'G', kind: 'group' });
  access.setMode({ id: 'G', kind: 'group', appId: '123', read: true, reply: true });
  access.sync();
  access.disconnect();
  access.connect({ groupName: async () => 'current' }, '123');
  access.sync();
  delayed.resolve('expired');
  await tick();
  assert.equal(access.dialogues()[0].name, 'current');
});

test('a replacement retry and manual disconnect invalidate outstanding backoff timers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = new Connection(new AdminEvents());
  const recovered = [];
  state.scheduleRetry('test', 0, () => recovered.push('old'));
  state.scheduleRetry('test', 0, () => recovered.push('new'), 5000);
  t.mock.timers.tick(3000);
  assert.deepEqual(recovered, []);
  t.mock.timers.tick(2000);
  assert.deepEqual(recovered, ['new']);
  state.scheduleRetry('test', 0, () => recovered.push('stale'));
  state.stop('');
  t.mock.timers.tick(3000);
  assert.equal(state.phase, 'idle');
  assert.deepEqual(recovered, ['new']);
});

test('revoked conversations reject late receipts even after the same group is admitted again', () => {
  const storage = new Conversations('bot', {});
  const first = msg('1');
  assert.ok(storage.append(first));
  const old = storage.admit(first, [first]);
  storage.forget(room);
  const second = msg('2');
  storage.append(second);
  const current = storage.admit(second, [second]);
  storage.delivered(room, old, { id: 'late' }, 'stale reply', '1');
  storage.delivered(room, current, { id: 'ok' }, 'new reply', '2');
  assert.equal(storage.messages.get(room, '1'), undefined);
  assert.deepEqual(
    current.snapshot().rows.map((r) => JSON.parse(r).id),
    ['2', 'ok'],
  );
  assert.equal(old.stats().retained, 1);
  assert.deepEqual(storage.gates.get(room).snapshot().rows.map(r => JSON.parse(r).id), ['2', 'ok']);
  assert.equal(storage.append(msg('ok', {isSelf:true})), false);
});

test('automatic captions and targeted reads share one loader, cancelled work can be prepared again', async () => {
  const data = new Conversations('bot', {});
  const media = new ImagePreparation(data);
  const image = msg('image', { attachments: [{ id: 'img', kind: 'image' }] });
  data.append(image);
  let attempts = 0;
  const started = Promise.withResolvers();
  media.register(image, async (m, signal) => {
    attempts++;
    if (attempts === 1) {
      started.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    }
    m.attachments[0].description = 'caption';
  });
  media.describeLater(image);
  await started.promise;
  media.scheduler.cancelAll();
  await media.scheduler.idle();
  const signal = new AbortController().signal;
  await Promise.all([media.prepareOnce(image, signal), media.prepareOnce(image, signal)]);
  assert.equal(attempts, 2);
  assert.equal(JSON.parse(data.gates.get(room).snapshot().rows[0]).attachments[0].description, 'caption');
});

test('a targeted read retries a failed shared caption flight once without duplicate loaders',async()=>{
  const data=new Conversations('bot',{});
  const media=new ImagePreparation(data);
  const image=msg('retry-image',{attachments:[{id:'img',kind:'image'}]});
  data.append(image);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let attempts=0;
  media.register(image,async m=>{
    attempts++;
    if(attempts===1){entered.resolve();await release.promise;throw Error('temporary');}
    m.attachments[0].description='retried caption';
  });
  media.describeLater(image);
  await entered.promise;
  const reads=Promise.all([
    media.prepareOnce(image,new AbortController().signal),
    media.prepareOnce(image,new AbortController().signal),
  ]);
  release.resolve();
  await reads;
  assert.equal(attempts,2);
  assert.equal(image.attachments[0].description,'retried caption');
});

test('composed agents follow provider refresh while retaining the same routing scope', async () => {
  const target = (model) => ({
    provider: 'openai-codex',
    model,
    ready: true,
    reasoning: 'none',
    images: true,
    search: false,
  });
  const calls = [];
  const providers = (model) => ({
    'openai-codex': {
      async complete(request, route) {
        calls.push({ model: route.model, session: request.cacheSessionId });
        return { text: model };
      },
    },
  });
  const engine = new ModelExecutor(cfg, 'deepseek', providers('a'), undefined, target('first'));
  const router = new ModelRouter(engine);
  const signal = new AbortController().signal;
  const before = router.visionCacheVersion;
  assert.equal((await router.describeImage('fake', signal)).summary, 'a');
  router.refreshPi(target('second'), providers('b'));
  assert.equal(router.visionCacheVersion, before);
  assert.equal((await router.describeImage('fake', signal)).summary, 'b');
  assert.deepEqual(
    calls.map((c) => c.model),
    ['first', 'second'],
  );
  assert.ok(calls[0].session && calls[0].session === calls[1].session);
});

test('named console composition preserves the external state and action contracts', async (t) => {
  const dir = workspace(t);
  const models = new ModelRouter(cfg, 'deepseek', {});
  const panel = new Controller({
    config: cfg,
    file: join(dir, 'admin.local.json'),
    models,
    allowSend: true,
    initialUrl: 'ws://127.0.0.1:6700',
  });
  t.after(() => panel.shutdown());
  const state = panel.snapshot();
  assert.equal(state.phase, 'idle');
  assert.equal(state.allowSend, false);
  await assert.rejects(panel.action('constructor', {}), InputError);
  await assert.rejects(panel.action('__proto__', {}), InputError);
  await panel.action('clear', { channel: 'log' });
  assert.equal(panel.snapshot().entries.log.length, 0);
  assert.ok(panel.version > state.version);
});

test('an aborted image waiter releases immediately while the joined loader still serves its peer',
  {timeout:3000},async()=>{
  const media=new ImagePreparation(new Conversations('bot',{}));
  const photo=msg('pending',{attachments:[{id:'one',kind:'image'}]});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let count=0;
  media.register(photo,async (m,signal)=>{
    count++;
    entered.resolve();
    await release.promise;
    signal.throwIfAborted();
    m.attachments[0].description='shared';
  });
  const stop=new AbortController();
  const reader=media.prepareOnce(photo,stop.signal);
  await entered.promise;
  const peer=media.prepareOnce(photo,AbortSignal.timeout(2000));
  stop.abort();
  try {
    await assert.rejects(reader,{name:'AbortError'});
    assert.equal(media.scheduler.busy,true);
  } finally {release.resolve();}
  await peer;
  assert.equal(count,1);
  assert.equal(photo.attachments[0].description,'shared');
});

test('a saturated media queue shares a running batch and never runs a targeted loader outside capacity',async t=>{
  const data=new Conversations('bot',{}),media=new ImagePreparation(data);
  media.scheduler.configure(1);
  const start=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(async()=>{release.resolve();await media.scheduler.idle();});
  let live=0,peak=0;
  const calls=[];
  const add=id=>{
    const m=msg(id,{attachments:[{id:'img',kind:'image'}]});
    data.append(m);
    media.register(m,async()=>{
      calls.push(id);
      peak=Math.max(peak,++live);
      if(id==='first'){start.resolve();await release.promise;}
      live--;
    });
    return m;
  };
  const first=add('first'),extra=add('extra');
  assert.ok(media.scheduleTurn(room,[first.id],new Set([first]),()=>{}));
  await start.promise;
  for(let i=0;i<32;i++)media.describeLater(add('waiting'+i));
  assert.equal(media.scheduler.pendingCount,32);
  const signal=AbortSignal.timeout(5000);
  const join=media.prepareOnce(first,signal);
  await assert.rejects(media.prepareOnce(extra,signal),{code:'BUSY'});
  assert.deepEqual(calls,['first']);
  release.resolve();
  await join;
  await media.scheduler.idle();
  await media.prepareOnce(extra,signal);
  assert.equal(peak,1);
  assert.equal(calls.length,34);
  assert.equal(new Set(calls).size,calls.length);
});

test('targeted readers finish on their own image while the rest of the automatic batch is still blocked',async t=>{
  const data=new Conversations('bot',{}),media=new ImagePreparation(data);
  media.scheduler.configure(1);
  const a=msg('a'),b=msg('b');
  const entered=Promise.withResolvers(),second=Promise.withResolvers(),one=Promise.withResolvers(),two=Promise.withResolvers();
  const calls=[];
  t.after(async()=>{one.resolve();two.resolve();await media.scheduler.idle();});
  for(const [m,start,permit] of [[a,entered,one],[b,second,two]]) {
    data.append(m);
    media.register(m,async()=>{calls.push(m.id);start.resolve();await permit.promise;});
  }
  media.scheduleTurn(room,['a','b'],new Set([a,b]),()=>{});
  await entered.promise;
  const first=media.prepareOnce(a,AbortSignal.timeout(1500));
  one.resolve();
  await second.promise;
  await first;
  await media.prepareOnce(a,AbortSignal.timeout(1500));
  assert.equal(media.scheduler.occupancy().running,1);
  two.resolve();
  await media.scheduler.idle();
  assert.deepEqual(calls,['a','b']);
});
