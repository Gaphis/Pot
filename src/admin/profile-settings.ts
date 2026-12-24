import { lstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { configSchema, type Config } from '../harness/contracts.js';
import { atomicText } from './profile-store.js';
import { InputError } from './transport/lifecycle.js';

const settings = configSchema.shape.profileRefresh;
const limit = settings.unwrap().shape.dailyCalls;
const change = z.strictObject({ previous: limit, next: limit });

export function saveProfileLimit(config: Config, file: string | undefined, input: unknown) {
  const { previous, next } = change.parse(input);
  if (!file || !lstatSync(file).isFile()) throw new InputError('当前没有可写的本机配置文件。');
  if (config.profileRefresh.dailyCalls !== previous)
    throw new InputError('画像额度已更新，请重新载入当前值。');
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  const current = settings.parse(disk.profileRefresh);
  if (current.dailyCalls !== previous)
    throw new InputError('本机配置中的画像额度已变化，请重启服务载入文件后再修改。');
  disk.profileRefresh = { ...(disk.profileRefresh ?? current), dailyCalls: next };
  atomicText(file, JSON.stringify(disk, null, 2) + '\n');
  config.profileRefresh.dailyCalls = next;
}
