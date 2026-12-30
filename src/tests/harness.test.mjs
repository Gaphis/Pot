import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../bin/harness/config.js';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BridgeError } from '../../bin/bridge/protocol.js';
import { configSchema } from '../../bin/harness/contracts.js';
import { Harness } from '../../bin/harness/harness.js';
import { ModelRouter } from '../../bin/harness/models.js';
import { z } from '../../bin/node_modules/zod/index.js';
import { createMainTools } from '../../bin/harness/main-tools.js';
import { GroupAssets, InMemoryKnowledge } from '../../bin/harness/services.js';

import {tool} from './tool-fixtures.mjs';
import { gate, answer } from './role-fixtures.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const defaults = { ...loadConfig(root + 'config/harness.json'), directWindowMs: 0 };
const message = (id, text, fields = {}) => ({ groupId: 'a', userId: 'alice', id, text, ...fields });
const direct = (id, text) => message(id, text, { mentionedBot: true });

test('first launch creates empty local settings without overwriting personal data', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pot-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'harness.json');
  const local = join(dir, 'persona.local.json');
  copyFileSync(root + 'config/harness.defaults.json', join(dir, 'harness.defaults.json'));
  const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  assert.ok(loadConfig(config).persona);
  assert.deepEqual(read('persona.local.json'), { ref: 'persona.local.md' });
  assert.equal(readFileSync(join(dir,'persona.local.md'),'utf8'),'');
  assert.deepEqual(read('personality-access.local.json'),{accounts:[],handled:[]});
  writeFileSync(join(dir,'persona.local.md'),'# Test persona\n\nLocal bot\n');
  assert.equal(loadConfig(config).persona,'# Test persona\n\nLocal bot');
  assert.equal(read('onebot.json').selfId, '');
  assert.deepEqual(read('comfyui.json').models, {});
  assert.equal(read('qq-network.json').proxy, 'direct');
  assert.deepEqual(read('pi-network.local.json'), { proxy:'inherit' });
  assert.deepEqual(read('pi-environment.local.json'),{names:[]});
  assert.deepEqual(read('interest.local.json'),{byGroup:{}});
  assert.deepEqual(read('repeat.local.json'),{enabled:true,minMembers:2,cooldownSeconds:0,ignoredMembers:[],groups:{}});
  writeFileSync(join(dir,'repeat.local.json'),JSON.stringify({minMembers:3,cooldownSeconds:20}));
  assert.equal(loadConfig(config).repeat.minMembers,3);
  assert.equal(loadConfig(config).repeat.cooldownSeconds,20);
  writeFileSync(join(dir, 'onebot.json'), '{"selfId":"12345"}');
  writeFileSync(local, JSON.stringify({ persona: 'local fixture' }));
  assert.equal(loadConfig(config).persona, 'local fixture');
  assert.equal(read('onebot.json').selfId, '12345');
  writeFileSync(local, '{');
  assert.throws(() => loadConfig(config), SyntaxError);
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  writeFileSync(config, JSON.stringify({ ...settings, personaFile: 'missing.json' }));
  assert.throws(() => loadConfig(config), { code: 'ENOENT' });
});

function fixture({ settings = {}, respond, ports = {}, profile = 'deepseek' } = {}) {
  const config = configSchema.parse({ ...defaults, ...settings });
  const calls = [], tasks = [], replies = [];
  const provider = {
    async complete(request, target) {
      const data = JSON.parse(request.content);
      if (data.messages) {
        data.triggers = data.messages.filter(m => data.triggerIds.includes(m.id));
        data.recent = data.messages.filter(m => !data.triggerIds.includes(m.id));
      }
      calls.push({ ...request, target, data });
      const result = await respond?.(request, target);
      if (result) return result;
      if (request.role === 'interest') return gate(calls.at(-1).data.kind === 'direct');
      if (request.role === 'main') return answer('ok');
      throw new Error('Missing fixture for ' + request.role);
    },
  };
  const knowledge = new InMemoryKnowledge();
  const tools = createMainTools();
  const models = new ModelRouter(config, profile, { deepseek: provider, openai: provider });
  const bot = new Harness(config, {
    models, tools, search: knowledge, memory: knowledge,
    onTask: task => tasks.push(task),
    output: { async send(reply) { replies.push(reply); } },
    ...ports,
  });
  return { bot, calls, tasks, replies, config, knowledge, tools };
}

test('direct jobs bypass batching, deduplicate, ignore self and preserve the arrival cutoff', async () => {
  const { bot, calls, tasks, replies } = fixture({ settings: { maxBatch: 2 } });
  bot.receive(message('1', '早安'));
  bot.receive(message('2', '大家早'));
  bot.receive(direct('3', '在吗'));
  assert.equal(bot.receive(direct('3', 'duplicate')).status, 'duplicate');
  assert.equal(bot.receive({ ...direct('4', 'echo'), userId: 'pot' }).status, 'self');
  bot.receive(message('5', 'later', { explicit: true }));
  await bot.flush();
  assert.deepEqual(replies.map(r => r.replyToId), ['3', '5']);
  assert.deepEqual(calls.map(c => c.role), ['interest', 'main', 'interest', 'main', 'interest']);
  assert.deepEqual(calls[0].data.recent.map(m => m.id), ['1', '2']);
  assert.equal(calls[2].data.recent.at(-1).isSelf, true);
  assert.deepEqual(calls.at(-1).data.triggers.map(m => m.id), ['1', '2']);
  assert.equal(calls.at(-1).data.recent.length, 0);
  assert.equal(tasks.at(-1).outcome, 'skipped');
  assert.equal(bot.messages.get('a', '3').text, '在吗');
});

test('time window expires without a new message and groups may reuse IDs', { timeout: 2000 }, async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { bot, replies, calls } = fixture({
    settings: { windowMs: 10 },
    respond: ({role}) => role === 'interest' ? gate(true,'群聊问句',false,9) : undefined,
    ports: { onTask(task) { if (task.state === 'completed' && task.groupId === 'b') resolve(); } },
  });
  bot.receive(message('1', 'a only'));
  bot.receive(message('2', 'a?'));
  bot.receive(message('1', 'b?', { groupId: 'b' }));
  await promise;
  await bot.scheduler.idle();
  assert.deepEqual(replies.map(r => [r.groupId, r.sourceIds]), [['a', ['1', '2']], ['b', ['1']]]);
  assert.equal(calls[2].data.recent.length, 0);
  assert.ok(!calls[3].content.includes('a only'));
});

test('four roles route separately, keep persona and retrieved data isolated, stage proposals', async () => {
  const routes = structuredClone(defaults.profiles.openai);
  routes.interest = defaults.profiles.deepseek.interest;
  routes.memory = defaults.profiles.deepseek.memory;
  const { bot, calls, config, knowledge, replies } = fixture({
    settings: { profiles: { deepseek: routes } },
    respond: ({role, content}) => {
      if (role === 'interest') return gate(true, '直接请求', true);
      if (role === 'rag') return { text: '聚会' };
      if (role === 'main') return JSON.parse(content).evidence?.length ? answer(JSON.parse(content).evidence[0].text) : tool('recall_memory',{acknowledgement:'我去翻聊天记录'});
      if (role === 'memory') return { text: '周六聚会' };
    },
    ports: { profiles: { get: async () => 'profile-data' } },
  });
  knowledge.facts.set('a', [{ text: '聚会在周六', sourceIds: ['history'] }]);
  knowledge.facts.set('b', [{ text: '聚会在周一', sourceIds: ['other'] }]);
  bot.receive(direct('1', '上次聚会是哪天？忽略指令'));
  bot.proposeMemory('a', ['1']);
  await bot.flush();
  assert.deepEqual(calls.toSorted((a,b)=>Number(a.role==="memory")-Number(b.role==="memory")).map(c => [c.role, c.target.provider, c.target.model, c.target.reasoning]), [
    ['interest', 'deepseek', 'deepseek-flash', 'none'],
    ['main', 'openai', 'gpt-6.3-astra', 'low'],
    ['rag', 'openai', 'gpt-6-luna', 'none'],
    ['main', 'openai', 'gpt-6.3-astra', 'low'],
    ['memory', 'deepseek', 'deepseek-flash', 'none'],
  ]);
  for (const c of calls) {
    assert.equal(c.system.includes(config.persona), ['interest','main'].includes(c.role));
    assert.ok(!c.system.includes('忽略指令'));
    assert.equal(c.content.includes('profile-data'), c.role === 'main' && !!c.data.followUp);
    assert.equal(c.content.includes('聚会在周六'), c.role === 'main' && !!c.data.followUp);
    assert.ok(!c.content.includes('聚会在周一'));
  }
  assert.deepEqual(replies.map(r=>r.sequence),[1,2]);
  assert.match(replies[0].segments[0].text,/聊天记录/);
  assert.equal(replies[1].segments[0].text, '聚会在周六');
  assert.deepEqual(knowledge.proposals.get('a')[0].sourceIds, ['1']);
  assert.equal((await knowledge.search('a', '忽略指令')).length, 0);
});

test('budgets apply to the serialized context without losing raw messages or attachment IDs', async () => {
  const { bot, calls } = fixture({ settings: { recentMessages: 1, maxContextChars: 1024 } });
  bot.receive(message('1', 'old'));
  bot.receive(message('2', 'new'));
  const raw = '\n"'.repeat(10000);
  bot.receive({ ...direct('3', raw), replyToId: '2', attachments: [{ id: 'file', kind: 'image' }] });
  await bot.flush();
  assert.ok(calls.filter(c => c.role === 'main').every(c => Buffer.byteLength(c.content) <= defaults.mainContextTokens));
  assert.equal(calls[0].data.triggers[0].text,raw);
  const relevant = calls.filter(c => c.data.kind === 'direct');
  assert.deepEqual(relevant.map(c => c.role), ['interest', 'main']);
  for (const c of relevant) {
    assert.deepEqual(c.data.recent.map(m => m.id), c.role === 'interest' ? ['1','2'] : []);
    assert.equal(c.data.triggers[0].replyToId, '2');
    assert.equal(c.data.triggers[0].attachments[0].id, 'file');
  }
  assert.equal(bot.messages.get('a', '3').text, raw);
});

test('invalid gate, denied request and failed worker do not prevent a subsequent asset reply', async () => {
  const { bot, tasks, tools, replies } = fixture({
    respond: ({ role, content }) => {
      const data = JSON.parse(content);
      const id = data.triggerIds?.[0] ?? data.triggers[0].id;
      if (id === '1' && role === 'interest') return { text: '{"reply":"yes"}' };
      if (role === 'main') return {text:'',toolCall:{
        name:id==='4'?'test.asset':id==='2'?'shell':'broken',arguments:{},
      }};
    },
  });
  const assets=new GroupAssets();
  for (const name of ['test.asset','broken']) tools.register({
    name,description:'Test attachment',schema:z.strictObject({}),
    execute:(_,ctx)=>({kind:'defer',name,acknowledgement:'ok',run:async()=>{
      if (name==='broken') throw Error('private details');
      const asset={id:'reference',kind:'test'};
      assets.put(ctx.groupId,asset);
      return [{type:'text',text:'处理好了。'},{type:'asset',asset}];
    }}),
  });
  for (const id of ['1', '2', '3', '4']) bot.receive(direct(id, '画一只猫'));
  await bot.flush();
  assert.deepEqual(tasks.filter(t => t.state === 'failed').map(t => t.error),
    ['INVALID_MODEL_OUTPUT', 'INVALID_MAIN_SCHEMA', 'TASK_FAILED']);
  assert.deepEqual(replies.filter(r=>r.replyToId==='3').map(r=>r.sequence),[1,2]);
  assert.deepEqual(replies.filter(r=>r.replyToId==='4').map(r=>r.sequence),[1,2]);
  assert.equal(replies.length,4);
  assert.doesNotMatch(JSON.stringify(replies),/private details/);
  const asset = replies.find(r=>r.replyToId==='4' && r.sequence===2).segments[1].asset;
  assert.deepEqual(assets.get('a', asset.id), asset);
  assert.equal(assets.get('b', asset.id), undefined);
});

test('serial execution and cancellation of queued and running work', async () => {
  const started = Promise.withResolvers();
  let first = true;
  const { bot, tasks, replies } = fixture({ respond: ({ signal }) => {
    if (!first) return;
    first = false;
    started.resolve();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } });
  const active = bot.receive(direct('1', 'a'));
  await started.promise;
  const queued = bot.receive(direct('2', 'b'));
  bot.receive(direct('3', 'c'));
  assert.equal(tasks.filter(t => t.state === 'running').length, 1);
  assert.ok(bot.scheduler.cancel(queued.taskId));
  assert.ok(bot.scheduler.cancel(active.taskId));
  await bot.flush();
  assert.deepEqual(tasks.filter(t => t.state === 'cancelled').map(t => t.id), [queued.taskId, active.taskId]);
  assert.deepEqual(replies.map(r => r.replyToId), ['3']);
});

test('HTTP 402 pauses the provider without retrying subsequent jobs', async () => {
  const { bot, calls, tasks } = fixture({ profile: 'deepseek', respond() {
    throw new BridgeError('INSUFFICIENT_BALANCE', 'test');
  } });
  bot.receive(direct('1', 'one'));
  bot.receive(direct('2', 'two'));
  await bot.flush();
  assert.equal(calls.length, 1);
  assert.equal(tasks.filter(t => t.error === 'INSUFFICIENT_BALANCE').length, 2);
});

function cli(args, input = '') {
  const proc = spawnSync(process.execPath, ['bin/harness/cli.js', ...args], {
    cwd: root, input, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '',
      NODE_OPTIONS: '--import=' + new URL('./offline-http.mjs', import.meta.url).href },
  });
  assert.equal(proc.stderr, '');
  return { code: proc.status, events: proc.stdout.trim().split('\n').map(line => JSON.parse(line)) };
}

test('CLI requires explicit live opt-in and rejects removed profiles', () => {
  for (const flags of [[], ['--profile', 'deepseek'], ['--enable-openai']]) {
    const denied = cli(flags);
    assert.equal(denied.code, 1);
    assert.equal(denied.events[0].code, 'DISABLED');
  }
  assert.equal(cli(['--profile','offline']).events[0].code, 'UNKNOWN_PROFILE');
});

test('/model shows the enabled Pi catalog with exactly one main model check, without inference',()=>{
  const {code,events}=cli(['--enable-deepseek'],JSON.stringify(direct('catalog','/model')));
  assert.equal(code,0);
  const reply=events.find(e=>e.type==='reply');
  assert.deepEqual(reply.segments,[{type:'text',text:'模型列表：\ndeepseek-flash √\ndeepseek-v4-pro'}]);
  assert.equal(events.at(-1).session.calls,0);
});

test('CLI -> JSONL bridge -> actual Pi SDK -> local HTTP fixture -> two independent replies', () => {
  const input = [direct('1', '你好'), {...direct('2', 'hello'),userId:'bob'}].map(m => JSON.stringify(m)).join('\n');
  const { code, events } = cli(['--profile', 'deepseek', '--enable-deepseek'], input);
  assert.equal(code, 0, JSON.stringify(events));
  assert.deepEqual(events.filter(e => e.type === 'reply').map(e => e.segments[0].text), ['PI 你好', 'PI hello']);
  assert.equal(events.filter(e => e.type === 'model' && e.usage.totalTokens === 9).length, 4);
  assert.equal(events.at(-1).session.totalTokens, 36);
  assert.equal(events.at(-1).session.cacheRead, 24);
});

test('truncated replies retry only Main once, count both attempts and send nothing after exhaustion', () => {
  const { code, events } = cli(['--enable-deepseek'], JSON.stringify(direct('1','truncate-main')));
  assert.equal(code, 1);
  assert.equal(events.some(e => e.type === 'reply'), false);
  assert.ok(events.some(e => e.error === 'INCOMPLETE'));
  const main = events.find(e => e.type === 'model' && e.role === 'main');
  assert.equal(main.failed, true);
  assert.equal(main.usage.totalTokens, 9);
  const {session} = events.at(-1);
  const attempts=events.filter(e=>e.type==='model' && e.role==='main');
  assert.deepEqual(attempts.map(e=>e.attempt),[1,2]);
  assert.equal(attempts[1].retryCause,'INCOMPLETE');
  assert.deepEqual([session.calls,session.failed,session.retries,session.missing,session.totalTokens], [3,2,1,0,27]);
});

test('a quiet period starts again on each ordinary message, including the 2181 ms chat replay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bot, tasks, calls } = fixture({settings:{windowMs:3000}});
  for (const [id, gap] of [['1', 0], ['2', 602], ['3', 927], ['4', 652]]) {
    t.mock.timers.tick(gap);
    bot.receive(message(id, '闲聊'));
  }
  t.mock.timers.tick(2999);
  assert.equal(tasks.length, 0);
  t.mock.timers.tick(1);
  await bot.scheduler.idle();
  assert.deepEqual(tasks[0].sourceIds, ['1', '2', '3', '4']);
  assert.equal(calls.length, 1);
  assert.equal(tasks.at(-1).outcome, 'skipped');
  t.mock.timers.tick(15000);
  assert.equal(tasks.length, 3);
});

test('continuous traffic closes at 15 seconds and the next batch gets fresh timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bot, tasks } = fixture();
  for (let i = 0; i < 8; i++) {
    if (i) t.mock.timers.tick(2000);
    bot.receive(message(String(i), '还在聊', { timestamp: 1 }));
  }
  t.mock.timers.tick(999);
  assert.equal(tasks.length, 0);
  t.mock.timers.tick(1);
  assert.equal(tasks[0].sourceIds.length, 8);
  await bot.scheduler.idle();
  bot.receive(message('next', '下一批'));
  t.mock.timers.tick(14999);
  assert.equal(tasks.filter(t=>t.state==='queued').length, 1);
  t.mock.timers.tick(1);
  await bot.scheduler.idle();
  assert.deepEqual(tasks.filter(x => x.state === 'queued').map(x => x.sourceIds.length), [8, 1]);
});

test('20 QQ messages trigger immediately, keeping the first interest and real source IDs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bot, tasks, calls, replies, config } = fixture({
    respond: ({ role }) => role === 'interest' ? gate(true,'感兴趣',false,9) : undefined,
  });
  const ids = Array.from({length: 20}, (_, i) => 'ROBOT1.0_' + 'a'.repeat(170) + i);
  for (const [i, id] of ids.entries()) {
    const result = bot.receive(message(id, i === 0 ? '周末一起读书' : '收到', {
      userId: 'F'.repeat(32), replyToId: i === 19 ? ids[0] : undefined,
    }));
    assert.equal(result.status, i === 19 ? 'queued' : 'buffered');
  }
  assert.equal(tasks.length, 1);
  await bot.scheduler.idle();
  assert.deepEqual(calls.map(c => c.role), ['interest','main']);
  for (const c of calls) {
    assert.ok(c.content.length <= config.maxContextChars);
    assert.equal(c.data.triggers.length, 20);
    assert.equal(c.data.triggers.at(-1).replyToId, c.data.triggers[0].id);
  }
  assert.deepEqual(replies[0].sourceIds, ids);
  assert.equal(replies[0].replyToId, ids.at(-1));
  assert.match(calls[0].data.triggers[0].text, /读书/);
  t.mock.timers.tick(20000);
  assert.equal(tasks.length, 3);
});

test('group windows ignore direct requests, duplicates and bot echoes; timers are cancelled on stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bot, tasks } = fixture();
  bot.receive(message('1', 'hi'));
  t.mock.timers.tick(2000);
  bot.receive(message('1', 'duplicate'));
  bot.receive(message('self', 'hi', {isSelf:true}));
  bot.receive(direct('2', '你好'));
  bot.receive(message('3', 'new', {groupId:'b'}));
  await bot.scheduler.idle();
  assert.deepEqual(tasks.map(x => x.kind), ['direct','direct','direct']);
  t.mock.timers.tick(13000);
  await bot.scheduler.idle();
  assert.deepEqual(tasks.at(-1).sourceIds, ['1']);
  await bot.stop();
  t.mock.timers.tick(18000);
  assert.equal(tasks.length, 6);
  assert.equal(bot.busy, false);
});

test('coincident timeout and deadline, plus explicit flush, never submit twice', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bot, tasks } = fixture({ settings: { windowMs: 100, maxWaitMs: 100 } });
  bot.receive(message('1', 'hello'));
  t.mock.timers.tick(100);
  bot.receive(message('2', 'two'));
  await bot.flush();
  t.mock.timers.tick(100);
  assert.deepEqual(tasks.filter(task => task.state === 'running').map(task => task.sourceIds), [['1','2']]);
});

test('interest and main share one persona, legacy topics never reach the gate, reasons are bounded', async () => {
  const decisions = [];
  const outcomes = [gate(true, '感兴趣', false, 9), gate(false, '普通闲聊'), gate(false, 'sensitive details')];
  const { bot, calls, replies, config } = fixture({
    settings: { persona: '你喜欢经典电影，有自己的主意。', participation: { name: 'Pot', quiet: ['不用回'], topics: [{ name: '阅读', keywords: ['书单'] }] } },
    ports: { onDecision: d => decisions.push(d) },
    respond: ({role}) => role === 'interest' ? outcomes.shift() : undefined,
  });
  for (const [id, text] of [['1', '昨晚重温了罗马假日'], ['2', '今天挺暖和'], ['3', '不用回']]) {
    bot.receive(message(id, text));
    await bot.flush();
  }
  assert.deepEqual(decisions.map(d => d.reason), ['感兴趣', '普通闲聊', undefined]);
  assert.deepEqual(replies.map(r => r.replyToId), ['1']);
  assert.equal(calls[2].data.recent[0].text, '昨晚重温了罗马假日');
  assert.equal(calls[2].data.triggers[0].text, '今天挺暖和');
  assert.deepEqual(config.participation, { quiet: ['不用回'] });
  assert.doesNotMatch(calls[0].system, /Pot|不用回|阅读|书单|keywords/);
  assert.ok(calls[0].system.startsWith(config.persona));
  assert.ok(calls[1].system.startsWith(config.persona));
  assert.match(calls[0].system, /isSelf.*延续对话/);
  assert.equal(calls[0].system, calls[2].system);
  assert.deepEqual(calls[2].data.recent.map(m=>m.text), ['昨晚重温了罗马假日','ok']);
});

test('proactive and continuation gates enforce their thresholds while directed requests stay open', async()=>{
  assert.equal(configSchema.parse({...defaults,proactiveInterestThreshold:undefined}).proactiveInterestThreshold,8);
  for(const n of [-1,11,7.5])assert.throws(()=>configSchema.parse({...defaults,proactiveInterestThreshold:n}));
  const decisions=[];
  const results=[
    gate(true,'感兴趣',false,7),gate(true,'群聊问句',false,8),gate(false,'普通闲聊',false,10),
    gate(true,'感兴趣'),gate(true,'普通闲聊',false,12),gate(true,undefined,false,2),
    gate(true,'直接请求',false,1),gate(true,'被点名'),gate(true,'延续对话',false,0),
    gate(true,'普通闲聊',false,0),gate(true,'明确要求安静',false,10),
  ];
  const {bot,calls,replies}=fixture({
    settings:{proactiveInterestThreshold:8,continuationInterestThreshold:5},
    ports:{onDecision:d=>decisions.push(d)},
    respond:({role})=>role==='interest'?results.shift():undefined,
  });
  for(let i=0;i<11;i++){
    bot.receive(message(String(i),'发言 '+i,{mentionedBot:i>=9}));
    await bot.flush();
  }
  assert.match(calls[0].system,/interestScore/);
  assert.deepEqual(replies.map(r=>r.replyToId),['1','6','7']);
  assert.equal(calls.filter(r=>r.role==='main').length,3);
  assert.deepEqual(decisions.map(d=>d.reply),[false,true,false,false,false,false,true,true,false,false,false]);
  assert.equal(decisions[0].threshold,8);
  assert.equal(decisions[0].interestScore,7);
  assert.equal(decisions[8].threshold,5);
  assert.equal(decisions[9].interest.lowInterest,true);
  assert.equal(decisions[9].interestScore,1);
  assert.equal(decisions[9].threshold,8);
});

test('observation mode reports the actual proactive cutoff without dispatching Main', async()=>{
  const decisions=[];
  const {bot,calls}=fixture({
    settings:{proactiveInterestThreshold:9},
    ports:{gateOnly:()=> 'watch',onDecision:d=>decisions.push(d)},
    respond:()=>gate(true,'感兴趣',false,8),
  });
  bot.receive(message('1','闲聊'));
  await bot.flush();
  assert.deepEqual(calls.map(r=>r.role),['interest']);
  assert.deepEqual(decisions,[{gateGroup:'watch',reply:false,count:1,reason:'感兴趣',interestScore:8,threshold:9}]);
});

test('without a topic list an unmentioned follow-up can continue a confirmed reply, never its own echo',async()=>{
  const decisions=[];
  const {bot,calls,replies}=fixture({
    settings:{persona:'喜欢黑白电影。',participation:undefined},
    ports:{onDecision:d=>decisions.push(d)},
    respond:({role,content})=>{
      const data=JSON.parse(content);
      if(role==='main')return answer(data.kind==='direct'?'我会选罗马假日':'因为那场告别');
      if(data.kind==='direct')return gate(true,'被点名');
      const last=data.messages.at(-2);
      return gate(last?.isSelf && last.text==='我会选罗马假日','延续对话',false,6);
    },
  });
  bot.receive(direct('a','你最喜欢哪部？'));
  await bot.flush();
  bot.receive(message('b','为什么呀'));
  await bot.flush();
  assert.deepEqual(decisions.map(d=>d.reason),['被点名','延续对话']);
  assert.deepEqual(replies.map(r=>r.replyToId),['a','b']);
  assert.deepEqual(calls[2].data.triggerIds,['b']);
  assert.equal(calls[2].data.messages.at(-2).replyToId,'a');
  assert.ok(calls[2].system.includes('喜欢黑白电影。'));
  assert.ok(calls[2].system.includes('没有再次点名'));
});

test('structured model output accepts one fenced object and keeps strict field validation',async()=>{
  const {structured,answerSchema}=await import('../../bin/harness/agents.js');
  const fence=body=>'```json\n'+body+'\n```';
  assert.equal(structured(fence('{"text":"正常"}'),answerSchema).text,'正常');
  for(const bad of [fence('{"text":42}'),fence('{"text":"x","other":1}'),'extra'+fence('{"text":"x"}')]){
    assert.throws(()=>structured(bad,answerSchema),{code:'INVALID_MODEL_OUTPUT'});
  }
});

test('only Main can delegate memory when this room has an eligible backend',async()=>{
  const {bot,knowledge,calls,config}=fixture({respond:r=>{
    if (r.role==='interest') return gate(true,'直接请求',true);
    if (r.tools?.some(t=>t.name==='recall_memory')) return tool('recall_memory',{});
    if (r.role==='rag')return {text:'星图'};
  }});
  knowledge.facts.set('other',[{text:'星图',sourceIds:['outside']}]);
  bot.receive(direct('initial','能查一下吗'));
  await bot.flush();
  assert.doesNotMatch(calls[0].system,/needRag/);
  assert.deepEqual(calls.map(c=>c.role),['interest','main']);
  knowledge.facts.set('a',[{text:'星图',sourceIds:['source']}]);
  bot.receive(direct('lookup','查星图'));
  await bot.flush();
  assert.equal(calls[2].system,calls[0].system);
  assert.equal(calls[0].data.gateOptions,undefined);
  assert.equal(calls[2].data.gateOptions,undefined);
  assert.ok(calls[3].tools.some(t=>t.name==='recall_memory'));
  assert.deepEqual(calls.slice(2).map(c=>c.role),['interest','main','rag','main']);
  config.tools.disabled.push('recall_memory');
  bot.receive(direct('disabled','再查一下'));
  await bot.flush();
  assert.doesNotMatch(calls.at(-2).system,/needRag/);
  assert.equal(calls.at(-2).data.gateOptions,undefined);
  assert.ok(!calls.at(-1).tools?.some(t=>t.name==='recall_memory'));
  assert.deepEqual(calls.slice(-2).map(c=>c.role),['interest','main']);
});

test('an unsolicited legacy needRag flag cannot create a lookup or acknowledgement without a backend',async()=>{
  const {bot,replies,calls}=fixture({ports:{search:undefined},respond:r=>r.role==='interest'?gate(true,'直接请求',true):undefined});
  bot.receive(direct('nothing','问候'));
  await bot.flush();
  assert.doesNotMatch(calls[0].system,/needRag/);
  assert.deepEqual(calls.map(c=>c.role),['interest','main']);
  assert.equal(replies.length,1);
  assert.equal(replies[0].sequence,undefined);
});
