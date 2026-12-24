import { lstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { configSchema, mentionDailyRequests, type Config } from '../harness/contracts.js';
import { atomicText } from './profile-store.js';
import { InputError } from './transport/lifecycle.js';

const settings = configSchema.shape.profileRefresh;
const change = z.strictObject({ previous: mentionDailyRequests, next: mentionDailyRequests });

export function saveProfileLimit(config: Config, file: string | undefined, input: unknown) {
  const { previous, next } = change.parse(input);
  if (!file || !lstatSync(file, {throwIfNoEntry:false})?.isFile()) throw new InputError('当前没有可写的本机配置文件。');
  if (config.profileRefresh.mentionDailyRequests !== previous)
    throw new InputError('群内 @ 刷新上限已更新，请重新载入当前值。');
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  const current = settings.parse(disk.profileRefresh);
  if (current.mentionDailyRequests !== previous)
    throw new InputError('本机配置中的群内 @ 刷新上限已变化，请重启服务载入文件后再修改。');
  disk.profileRefresh = { ...current, mentionDailyRequests: next };
  atomicText(file, JSON.stringify(disk, null, 2) + '\n');
  config.profileRefresh.mentionDailyRequests = next;
}
