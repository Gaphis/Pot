import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { mentionBonus } from '../harness/chat/topic-interest.js';
import { configSchema, type Config } from '../harness/contracts.js';
import { atomicText } from './profile-store.js';
import { InputError } from './transport/lifecycle.js';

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
    if (!this.file || !lstatSync(this.file, {throwIfNoEntry:false})?.isFile()) throw new InputError('当前没有可写的本机配置文件。');
    if (!isDeepStrictEqual(settings.parse(this.config), previous))
      throw new InputError('阈值已在其他页面更新，请重新载入当前值。');
    const disk = JSON.parse(readFileSync(this.file, 'utf8'));
    if (!isDeepStrictEqual(settings.parse(disk), previous))
      throw new InputError('本机配置中的阈值已变化，请重启服务载入文件后再修改。');
    atomicText(this.file, JSON.stringify({ ...disk, ...next }, null, 2) + '\n');
    Object.assign(this.config, next);
  }
}
