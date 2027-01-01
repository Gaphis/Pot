import { loadTaskTypes } from './tasks/catalog.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepareDelivery } from './content/outgoing.js';
import { ContentRegistry,openContentRegistry } from './content/registry.js';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { retryDelay } from '../network/retry.js';
import type { Message } from './contracts.js';
import { BridgeError } from '../shared/errors.js';
import { readConfig, loadConfig } from './config.js';
import { StickerLibrary } from './stickers/library.js';
import { GroupArchive } from './group-archive.js';
import { Harness } from './harness.js';
import { SessionDocuments } from './documents/store.js';
import { downloadDocument } from '../plugin/qq/images.js';
import type { DocumentSource } from '../shared/documents.js';
import { ScheduledTasks } from './scheduled-tasks.js';
import {resolve,dirname,basename} from 'node:path';
import { ModelRouter } from './models.js';
import { legacyProblem } from './models/legacy.js';
import { PiProvider } from './pi-provider.js';
import { BridgeRegistry } from '../bridge/registry.js';
import { bridgePlugins } from '../plugin/bridge/catalog.js';
import { UsageMeter } from './usage.js';
import { InMemoryKnowledge, InMemoryMessages } from './services.js';

const { values } = parseArgs({ options: {
  config: { type: 'string' },
  bridges: { type: 'boolean', default:false },
  profile: { type: 'string', default: 'deepseek' },
  onebot: { type: 'string' },
  'onebot-send': { type: 'boolean', default: false },
  'stop-on-eof': { type: 'boolean', default: false },
  'enable-deepseek': { type: 'boolean', default: false },
  'enable-openai': { type: 'boolean', default: false },
} });

function emit(event: object) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

async function run() {
  const file=values.config ?? fileURLToPath(new URL('../../config/harness.json', import.meta.url));
  const config=values.config ? readConfig(file) : loadConfig(file);
  const profile = values.profile;
  const targets = config.profiles[profile];
  if (!Object.hasOwn(config.profiles, profile) || !targets) throw new BridgeError('UNKNOWN_PROFILE', 'Unknown profile.');
  const enabled = { deepseek: values['enable-deepseek'], openai: values['enable-openai'] };
  const receiveOnly = values.onebot && !values['onebot-send'];
  if (values['onebot-send'] && !values.onebot) throw new BridgeError('ONEBOT_CONFIG', 'Missing OneBot settings.');
  if (values.bridges && (enabled.deepseek || enabled.openai))
    throw new BridgeError('INVALID_REQUEST','Choose a bridge configuration or legacy provider flags.');
  if (!receiveOnly && !values.bridges) {
    const problem=legacyProblem(targets,enabled);
    if (problem==='DISABLED') throw new BridgeError('DISABLED', 'Live provider requires explicit opt-in.');
    if (problem==='NO_KEY') throw new BridgeError('NO_KEY', 'Missing provider key.');
  }
  const onebot = values.onebot
    ? await (await import('../plugin/onebot11/index.js')).OneBot.load(values.onebot)
    : undefined;
  const bridges=values.bridges && !receiveOnly
    ? new BridgeRegistry(bridgePlugins,resolve(dirname(resolve(file)),'bridges.local.json'),
      undefined,process.env,!!config.connectionRetries,()=>config.connectionTimeoutMs) : undefined;
  const pi = receiveOnly || bridges ? undefined : new PiProvider(enabled);
  // The CLI emits its own session totals. Share only the append-only request
  // ledger with Web Control so a CLI exit cannot overwrite its aggregates.
  const meter = new UsageMeter(undefined,undefined,resolve(dirname(file),'token-usage.local.requests.sqlite'));
  const base = values.onebot && dirname(resolve(values.onebot));
  const destinations = new Set(onebot?.destinations());
  const memoryRoot=base && resolve(base, basename(base)==='config' ? '..' : '.', 'memory');
  const stickers=memoryRoot && !receiveOnly ? new StickerLibrary(memoryRoot,()=>{},
    ()=>emit({type:'error',code:'STICKER_LIBRARY'})) : undefined;
  stickers?.start();
  const archive = memoryRoot ? new GroupArchive(memoryRoot,
    group => destinations.has(group), () => emit({type:'error',code:'MESSAGE_ARCHIVE'}),config.groupArchive.retentionDays) : undefined;
  const schedules=values.onebot && !receiveOnly ?
    new ScheduledTasks(resolve(dirname(values.onebot),'scheduled-tasks.local.sqlite')) : undefined;
  schedules?.configure(config.background.parallel);
  let host:Harness|undefined;
  let content:ContentRegistry|undefined;
  archive?.maintain();
  try {
    const models = new ModelRouter(config, profile, {
      deepseek: pi, openai: pi,
    }, event => emit({ type: 'model', ...event }));
    if (bridges) {
      await bridges.start();
      models.bindBridges(bridges.routes());
      bridges.onChange=routes=>models.bindBridges(routes);
    }
    models.onUsage(event => meter.record(event));
    const knowledge = new InMemoryKnowledge();
    const path=resolve(dirname(file),'content.local.json');
    content=onebot && !receiveOnly ? existsSync(path)
      ? openContentRegistry(models,path,()=>emit({type:'error',code:'CONTENT_SETTINGS'}))
      : new ContentRegistry(models) : undefined;
    const documents=content && new SessionDocuments(downloadDocument,Date.now,content);
    let onlineSince=Date.now();
    const bot = host = new Harness(config, {
      groupUsage:group=>meter.chatGroupUsage(group),
      onlineSince:()=>onlineSince,
      taskTypes:receiveOnly ? [] : loadTaskTypes(resolve(dirname(file),'task-agents.local.json')),
      archive, models, schedules, stickers, memory: knowledge, search: knowledge,
      documents,canSendMedia:kind=>!!content?.sender(kind),
      messages: onebot ? new InMemoryMessages(256) : undefined,
      output: onebot && archive ? {
        supports:(group,kind)=>onebot.supports(group,kind) && !!content?.sender('image'),
        async send(reply,signal,check) {
          const out=await prepareDelivery(content!,reply,signal,()=>check?.());
          out.guard();
          const receipt=await onebot.send(out.reply,signal,out.guard);
          return reply.localReport ? receipt : archive.sent(reply,receipt);
        },
      } : {
        async send(reply) { emit({ type: 'reply', ...reply }); },
      },
      onDecision(event) { emit({ type: 'gate', ...event }); },
      onSkip(_group,code,count) { emit({type:'dropped',code,count}); },
      onTask(task) {
        emit({ type: 'task', ...task, state:task.outcome==='deferred'?'deferred':task.state });
        if (task.state === 'failed') process.exitCode = 1;
      },
    });
    if (archive) archive.onReplayBlocked=(group,blocked)=>schedules?.holdForRecall(group,blocked);
    // A receive-only process has no durable consumers. Keep receipts on
    // disk for the next session that opens the sticker and timer stores.
    if (archive && stickers && schedules) archive.onHidden=(group,ids,owner)=>{
      const live=bot.purgeSources(group,ids);
      const cleaned=stickers.withdrawSources(group,ids);
      const timers=schedules.withdrawLinked(group,ids,live,owner);
      return cleaned && timers!==false;
    };
    if (onebot) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      // An unattended service can have stdin attached to /dev/null. Only a
      // caller owning a control pipe should use EOF as a shutdown signal.
      if (values['stop-on-eof']) {
        process.stdin.once('end',stop);
        process.stdin.resume();
      }
      try {
        const receive = (message: Message,documents?:DocumentSource[]) => {
          if (archive && !archive.receive(message,undefined,receiveOnly?'archive':'model')) return;
          if (receiveOnly) {
            if (!message.isSelf && bot.messages.append(message)) emit({ type: 'received', id: message.id });
            return;
          }
          try { bot.receive(message,undefined,undefined,documents); }
          catch { emit({ type: 'error', code: 'INVALID_MESSAGE' }); }
        };
        let attempt = 0;
        while (!controller.signal.aborted) {
          onlineSince = 0;
          try {
            await onebot.listen(receive, () => {
              onlineSince = Date.now();
              for (const group of onebot.destinations()) archive?.replay(group);
              schedules?.bind(onebot.destinations(),bot.runScheduled.bind(bot));
              emit({ type: 'onebot', connected: true, send: values['onebot-send'] });
            }, controller.signal,(group,id,user)=>{
              archive?.withdraw(group,id,user);
              bot.withdraw(group,id,user);
            },code=>emit({type:'error',code:'ONEBOT_'+code}));
          } catch (error) {
            if (!(error instanceof BridgeError) || error.code !== 'ONEBOT_DISCONNECTED') throw error;
            if (onlineSince && Date.now() - onlineSince >= 60000) attempt = 0;
            const retryMs = retryDelay(attempt++);
            emit({ type: 'onebot', connected: false, retryMs });
            // Cancel outstanding deliveries, retaining the bounded inbound ID history.
            schedules?.bind([],undefined,true);
            await bot.stop();
            await sleep(retryMs, undefined, { signal: controller.signal }).catch(error => {
              if (!controller.signal.aborted) throw error;
            });
          }
        }
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        if (values['stop-on-eof']) { process.stdin.off('end',stop);process.stdin.pause(); }
        schedules?.bind([]);
      }
      return;
    }
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      try {
        const receipt = bot.receive(JSON.parse(line));
        emit({ type: 'receipt', ...receipt });
      } catch {
        emit({ type: 'error', code: 'INVALID_MESSAGE' });
        process.exitCode = 1;
      }
    }
    await bot.flush();
  } finally {
    await host?.stop();
    await content?.close();
    await meter.close();
    const { session } = meter.snapshot();
    emit({ type: 'usage', session });
    archive?.stopMaintenance();
    archive?.close();
    await stickers?.close();
    await schedules?.close();
    await bridges?.close();
    await pi?.close();
  }
}

await run().catch(err => {
  emit({ type: 'error', code: err instanceof BridgeError ? err.code : 'HARNESS_ERROR' });
  process.exitCode = 1;
});
