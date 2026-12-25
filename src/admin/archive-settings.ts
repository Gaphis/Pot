import { updateConfig } from '../shared/config-store.js';
import { z } from 'zod';
import { configSchema, type Config } from '../harness/contracts.js';
import type { GroupArchive } from '../harness/group-archive.js';
import { InputError } from './transport/lifecycle.js';

const archiveSettings=configSchema.shape.groupArchive;
const days=archiveSettings.unwrap().shape.retentionDays.unwrap();
const update=z.strictObject({previous:days,next:days,confirmed:z.literal(true)});
export const archiveConfirmation=z.strictObject({through:z.int().nonnegative(),group:z.string().regex(/^[a-f0-9]{64}$/),confirmed:z.literal(true)});

export function archiveActions(config:Config, file:string|undefined, archive:GroupArchive,
    room:(key:string)=>string) {
  return {
    'archive-retention': (input:unknown)=>{
      const {previous,next}=update.parse(input);
      updateConfig(file, {
        previous, current: config.groupArchive.retentionDays,
        read: disk => archiveSettings.parse(disk.groupArchive).retentionDays,
        patch: disk => { disk.groupArchive={retentionDays:next}; },
        apply: () => { config.groupArchive.retentionDays=next; },
        conflict: '群存档保留天数已更改，请重新载入。',
      });
      archive.maintain(next);
    },
    'archive-clear': async (input:unknown)=>{
      const {group,through}=archiveConfirmation.parse(input);
      const id=room(group);
      if (through>archive.boundary(id)) throw new InputError('群存档已变化，请重新查询。');
      await archive.clear(id,through);
    },
  };
}
