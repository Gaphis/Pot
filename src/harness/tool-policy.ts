import { z } from 'zod';
import { toolName } from '../shared/tool-contract.js';

const rule = z.strictObject({
  allow: z.array(toolName).optional(),
  deny: z.array(toolName).optional(),
});
export const toolPolicy = z.strictObject({
  outboundReview: z.boolean().optional(),
  providers: z.record(toolName,z.string().min(1).max(160)).default({}),
  disabled: z.array(toolName).default([]),
  byGroup: z.record(z.string().min(1).max(128), rule).default({}),
  byModel: z.record(z.string().min(1).max(512), rule).default({}),
}).prefault({});
export type ToolPolicy = z.infer<typeof toolPolicy>;
export function permitted(policy: ToolPolicy, group: string, name: string, model?: string) {
  if ((name==='profile_lookup' || name==='profile_read') && !permitted(policy,group,'recall_memory',model)) return false;
  const rules = [policy.byGroup[group], model ? policy.byModel[model] : undefined];
  return !policy.disabled.includes(name) && rules.every(r => !r?.deny?.includes(name) && (!r?.allow || r.allow.includes(name)));
}
