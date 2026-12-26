import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { retryDelay } from '../network/retry.js';
import type { Message } from './contracts.js';
import { BridgeError } from '../shared/errors.js';
import { readConfig, loadConfig } from './config.js';
import { MentionAgent } from './mention.js';
import { StickerLibrary } from './stickers/library.js';
import { GroupArchive } from './group-archive.js';
import { Harness } from './harness.js';
import { SessionDocuments } from './documents/store.js';
import { downloadDocument } from '../plugin/qq/images.js';
import type { DocumentSource } from '../shared/documents.js';
import { ScheduledTasks } from './scheduled-tasks.js';
import {resolve,dirname,basename} from 'node:path';
import { ModelRouter } from './models.js';
import { PiProvider } from './pi-provider.js';
import { UsageMeter } from './usage.js';
import { InMemoryKnowledge, InMemoryMessages } from './services.js';

const { values } = parseArgs({ options: {
  config: { type: 'string' },
  profile: { type: 'string', default: 'deepseek' },
  onebot: { type: 'string' },
  'onebot-send': { type: 'boolean', default: false },
  'enable-deepseek': { type: 'boolean', default: false },
  'enable-openai': { type: 'boolean', default: false },
} });

function emit(event: object) {
  process.stdout.write(JSON.stringify(event) + '\n');
}

async function run() {
  const config = values.config ? readConfig(values.config) :
    loadConfig(new URL('../../config/harness.json', import.meta.url));
  const profile = values.profile;
  const targets = config.profiles[profile];
  if (!Object.hasOwn(config.profiles, profile) || !targets) throw new BridgeError('UNKNOWN_PROFILE', 'Unknown profile.');
  const enabled = { deepseek: values['enable-deepseek'], openai: values['enable-openai'] };
  const receiveOnly = values.onebot && !values['onebot-send'];
  if (values['onebot-send'] && !values.onebot) throw new BridgeError('ONEBOT_CONFIG', 'Missing OneBot settings.');
  if (!receiveOnly) {
    for (const { provider } of Object.values(targets)) {
      if ((provider!=='deepseek' && provider!=='openai') || !enabled[provider])
        throw new BridgeError('DISABLED', 'Live provider requires explicit opt-in.');
      const key = provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY';
      if (!process.env[key]?.trim()) throw new BridgeError('NO_KEY', 'Missing provider key.');
    }
  }
  const onebot = values.onebot
    ? await (await import('../plugin/onebot11/index.js')).OneBot.load(values.onebot)
    : undefined;
  const pi = receiveOnly ? undefined : new PiProvider(enabled);
  const meter = new UsageMeter();
  const base = values.onebot && dirname(resolve(values.onebot));
  const destinations = new Set(onebot?.destinations());
  const memoryRoot=base && resolve(base, basename(base)==='config' ? '..' : '.', 'memory');
  const stickers=memoryRoot && !receiveOnly ? new StickerLibrary(memoryRoot,()=>{},
    ()=>emit({type:'error',code:'STICKER_LIBRARY'})) : undefined;
  stickers?.start();
  const archive = memoryRoot ? new GroupArchive(memoryRoot,
    group => destinations.has(group), () => emit({type:'error',code:'MESSAGE_ARCHIVE'}),config.groupArchive.retentionDays) : undefined;
  archive?.maintain();
  const schedules=values.onebot && !receiveOnly ?
    new ScheduledTasks(resolve(dirname(values.onebot),'scheduled-tasks.local.sqlite')) : undefined;
  try {
    const models = new ModelRouter(config, profile, {
      deepseek: pi, openai: pi,
    }, event => emit({ type: 'model', ...event }));
    models.onUsage(event => meter.record(event));
    const knowledge = new InMemoryKnowledge();
    let onlineSince=Date.now();
    const bot = new Harness(config, {
      onlineSince:()=>onlineSince,
      mentions:onebot?new MentionAgent(models,config):undefined,
      archive, models, schedules, stickers, memory: knowledge, search: knowledge,
      documents:onebot && !receiveOnly ? new SessionDocuments(downloadDocument) : undefined,
      messages: onebot ? new InMemoryMessages(256) : undefined,
      output: onebot && archive ? {
        async send(reply, signal) { return archive.sent(reply, await onebot.send(reply, signal)); },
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
    if (onebot) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const receive = (message: Message,documents?:DocumentSource[]) => {
          if (archive && !archive.receive(message)) return;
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
              schedules?.bind(onebot.destinations(),bot.runScheduled.bind(bot));
              emit({ type: 'onebot', connected: true, send: values['onebot-send'] });
            }, controller.signal,(group,id,user)=>{
              archive?.withdraw(group,id);
              bot.withdraw(group,id,user);
            });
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
        schedules?.bind([]);
        await bot.stop();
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
    const { session } = meter.snapshot();
    emit({ type: 'usage', session });
    archive?.stopMaintenance();
    archive?.close();
    await stickers?.close();
    await schedules?.close();
    await pi?.close();
  }
}

await run().catch(err => {
  emit({ type: 'error', code: err instanceof BridgeError ? err.code : 'HARNESS_ERROR' });
  process.exitCode = 1;
});
