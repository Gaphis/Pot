import { z } from 'zod';
import { idFor,memberKey } from './member-id.js';
import { recognitionScope } from './recognition.js';

const options = z.strictObject({
  enabled:z.boolean(),
  minMembers:z.int().min(2).max(10),
  cooldownSeconds:z.int().min(0).max(86400),
  ignoredMembers:z.array(z.string().regex(/^#[A-Za-z0-9_-]{12}$/)).max(1024),
});
export const repeatSettings=z.strictObject({
  enabled:options.shape.enabled.default(true),
  minMembers:options.shape.minMembers.default(2),
  cooldownSeconds:options.shape.cooldownSeconds.default(0),
  ignoredMembers:options.shape.ignoredMembers.default([]),
  groups:z.record(z.string().regex(/^[a-f0-9]{12}$/),options.partial()).default({}),
}).prefault({});
export type RepeatSettings=z.infer<typeof repeatSettings>;

export function ruleFor(config:RepeatSettings,group:string) {
  const local=config.groups[recognitionScope(group)];
  const ignored=new Set([...config.ignoredMembers,...(local?.ignoredMembers ?? [])]);
  return {
    enabled:local?.enabled ?? config.enabled,
    minMembers:local?.minMembers ?? config.minMembers,
    cooldownSeconds:local?.cooldownSeconds ?? config.cooldownSeconds,
    excludesId: (id:string)=>ignored.has(id),
    ignores(user:string) {
      if (!ignored.size) return false;
      return ignored.has(idFor(memberKey(group,user)));
    },
  };
}
