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

const cfg = loadConfig(new URL('../../config/harness.json', import.meta.url));
const room = 'qq:123:group:G';
const msg = (id, extra = {}) =>
  messageSchema.parse({ id, groupId: room, userId: 'member', text: 'hello', ...extra });

function workspace(t) {
  const folder = mkdtempSync(join(tmpdir(), 'pot-components-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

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
  assert.notEqual(router.visionCacheVersion, before);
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
