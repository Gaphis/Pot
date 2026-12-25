import { updateConfig } from '../shared/config-store.js';
import { z } from 'zod';
import { configSchema, mentionDailyRequests, type Config } from '../harness/contracts.js';

const settings = configSchema.shape.profileRefresh;
const change = z.strictObject({ previous: mentionDailyRequests, next: mentionDailyRequests });

export function saveProfileLimit(config: Config, file: string | undefined, input: unknown) {
  const { previous, next } = change.parse(input);
  updateConfig(file, {
    previous, current: config.profileRefresh.mentionDailyRequests,
    read: disk => settings.parse(disk.profileRefresh).mentionDailyRequests,
    patch: disk => { disk.profileRefresh={...settings.parse(disk.profileRefresh),mentionDailyRequests:next}; },
    apply: () => { config.profileRefresh.mentionDailyRequests=next; },
    conflict: '群内 @ 刷新上限已更新，请重新载入当前值。',
    diskConflict: '本机配置中的群内 @ 刷新上限已变化，请重启服务载入文件后再修改。',
  });
}
