import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { BridgeError } from '../bridge/protocol.js';
import { loadConfig } from './config.js';
import { Harness } from './harness.js';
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
  const path = values.config ?? new URL('../../config/harness.json', import.meta.url);
  const config = loadConfig(path);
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
  try {
    const models = new ModelRouter(config, profile, {
      deepseek: pi, openai: pi,
    }, event => emit({ type: 'model', ...event }));
    models.onUsage(event => meter.record(event));
    const knowledge = new InMemoryKnowledge();
    let onlineSince=Date.now();
    const bot = new Harness(config, {
      onlineSince:()=>onlineSince,
      models, memory: knowledge, search: knowledge,
      messages: onebot ? new InMemoryMessages(256) : undefined,
      output: onebot ?? {
        async send(reply) { emit({ type: 'reply', ...reply }); },
      },
      onDecision(event) { emit({ type: 'gate', ...event }); },
      onTask(task) {
        emit({ type: 'task', ...task });
        if (task.state === 'failed') process.exitCode = 1;
      },
    });
    if (onebot) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        await onebot.listen(message => {
          if (receiveOnly) {
            if (!message.isSelf && bot.messages.append(message)) emit({ type: 'received', id: message.id });
            return;
          }
          if (bot.scheduler.pendingCount >= 32) {
            emit({ type: 'dropped', code: 'QUEUE_FULL' });
            return;
          }
          try { bot.receive(message); }
          catch { emit({ type: 'error', code: 'INVALID_MESSAGE' }); }
        }, () => {
          onlineSince=Date.now();
          emit({ type: 'onebot', connected: true, send: values['onebot-send'] });
        }, controller.signal);
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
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
    await pi?.close();
  }
}

await run().catch(err => {
  emit({ type: 'error', code: err instanceof BridgeError ? err.code : 'HARNESS_ERROR' });
  process.exitCode = 1;
});
