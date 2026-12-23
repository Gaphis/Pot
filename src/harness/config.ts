import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configSchema, personaSchema } from './contracts.js';

function createMissing(path: string, value: unknown) {
  if (existsSync(path)) return;
  try {
    writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

// Private settings stay on this machine. Never replace an existing file, even if malformed.
export function initLocalConfig(folder: string) {
  const harness = resolve(folder, 'harness.json');
  if (!existsSync(harness)) {
    createMissing(harness, JSON.parse(readFileSync(resolve(folder, 'harness.defaults.json'), 'utf8')));
  }
  createMissing(resolve(folder, 'persona.local.json'), { persona: '' });
  createMissing(resolve(folder, 'onebot.json'), {
    url: 'ws://127.0.0.1:6700/', selfId: '', groups: [], friends: [],
  });
  createMissing(resolve(folder, 'qq-network.json'), { proxy: 'direct' });
  createMissing(resolve(folder, 'comfyui.json'), {
    port: 8188, timeoutSeconds: 600, baseScale: 1, refineScale: 1.25,
    refineDenoise: 0.3, upscale: 1.5, models: {},
  });
}

export function loadConfig(path: string | URL) {
  const file = typeof path === 'string' ? path : fileURLToPath(path);
  const folder = dirname(file);
  if (basename(file) === 'harness.json' && existsSync(resolve(folder, 'harness.defaults.json'))) {
    initLocalConfig(folder);
  }
  const { personaFile, ...settings } = JSON.parse(readFileSync(path, 'utf8'));
  if (personaFile === undefined) return configSchema.parse(settings);
  const card = JSON.parse(readFileSync(resolve(folder, personaFile), 'utf8'));
  if (personaFile === 'persona.local.json' && card?.persona === '') card.persona = '你是群聊助手。';
  return configSchema.parse({ ...settings, ...personaSchema.parse(card) });
}
