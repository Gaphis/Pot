import { updateConfig } from '../shared/config-store.js';
import { z } from 'zod';
import { mentionBonus } from '../harness/topic-interest.js';
import { configSchema, type Config } from '../harness/contracts.js';

const settings = configSchema.pick({
  proactiveInterestThreshold: true,
  continuationInterestThreshold: true,
  directInterestThreshold: true,
}).strip();
const defaults = settings.parse({});
const fields = z.strictObject({
  proactiveInterestThreshold: settings.shape.proactiveInterestThreshold.unwrap(),
  continuationInterestThreshold: settings.shape.continuationInterestThreshold.unwrap(),
  directInterestThreshold: settings.shape.directInterestThreshold.unwrap(),
});
const change = z.strictObject({ previous: fields, next: fields });

// The running gate reads the same config object on every decision. Persist
// just the three fields so transient Pi routes and persona text never leak.
export class InterestSettings {
  constructor(private readonly config: Config, private readonly file?: string) {}

  snapshot() {
    return { values: settings.parse(this.config), defaults, editable: !!this.file, mentionBonus };
  }

  save(input: unknown) {
    const { previous, next } = change.parse(input);
    updateConfig(this.file, {
      previous, current: settings.parse(this.config),
      read: disk => settings.parse(disk),
      patch: disk => Object.assign(disk,next),
      apply: () => Object.assign(this.config,next),
      conflict: '阈值已在其他页面更新，请重新载入当前值。',
      diskConflict: '本机配置中的阈值已变化，请重启服务载入文件后再修改。',
    });
  }
}
