import { updateConfig } from '../shared/config-store.js';
import { basename, dirname, join } from 'node:path';
import { InputError } from '../shared/errors.js';
import { groupRule, interestScope, localInterest, thresholds } from '../harness/interest-policy.js';
import { z } from 'zod';
import { mentionBonus } from '../harness/topic-interest.js';
import { configSchema, type Config } from '../harness/contracts.js';

const settings = configSchema.pick({
  proactiveInterestThreshold: true,
  continuationInterestThreshold: true,
  directInterestThreshold: true,
  gateOutputRetries: true,
}).strip();
const defaults = settings.parse({});
const globalRule = thresholds.extend({gateOutputRetries: configSchema.shape.gateOutputRetries.unwrap()});
const change = z.union([
  z.strictObject({ previous: globalRule, next: globalRule }),
  // Threshold-only edits from older clients must preserve the retry limit.
  z.strictObject({ previous: thresholds.or(globalRule), next: thresholds }),
  z.strictObject({ scope:interestScope, previous:groupRule, next:groupRule }),
]);

// The running gate reads the same config object on every decision. Persist
// just the edited fields so transient Pi routes and persona text never leak.
export class InterestSettings {
  constructor(private readonly config: Config, private readonly file?: string,
    private readonly groups:()=>string[]=()=>[]) {}

  snapshot() {
    const byGroup=Object.fromEntries(this.groups().filter(id=>this.config.interestGroups[id])
      .map(id=>[id,this.config.interestGroups[id]]));
    return { values: settings.parse(this.config), defaults, editable: !!this.file, mentionBonus,
      ...(Object.keys(byGroup).length && {byGroup}) };
  }

  save(input: unknown) {
    const edit=change.parse(input);
    if ('scope' in edit) {
      const {scope,previous,next}=edit;
      if (!this.file || basename(this.file)!=='harness.json' || !this.groups().includes(scope))
        throw new InputError('该群当前不可编辑。');
      const apply=(rules:Config['interestGroups'])=>{
        if (Object.keys(next).length) rules[scope]=next;
        else delete rules[scope];
      };
      updateConfig(join(dirname(this.file),'interest.local.json'),{
        previous,current:this.config.interestGroups[scope] ?? {},
        read:disk=>localInterest.parse(disk).byGroup[scope] ?? {},
        patch:disk=>{
          const rules=localInterest.parse(disk).byGroup;
          apply(rules);
          disk.byGroup=rules;
          if (Buffer.byteLength(JSON.stringify(disk,null,2)+'\n')>262144)
            throw new InputError('群门控配置过大。');
        },
        apply:()=>apply(this.config.interestGroups),
        conflict:'本群设置已变化，请重新载入后再修改。',
      });
      return;
    }
    const {previous,next}=edit;
    const slice='gateOutputRetries' in previous ? settings : settings.omit({gateOutputRetries:true});
    updateConfig(this.file, {
      previous, current: slice.parse(this.config),
      read: disk => slice.parse(disk),
      patch: disk => Object.assign(disk,next),
      apply: () => Object.assign(this.config,next),
      conflict: '门控设置已在其他页面更新，请重新载入当前值。',
      diskConflict: '本机门控设置已变化，请重启服务载入文件后再修改。',
    });
  }
}
