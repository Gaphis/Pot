import { z } from 'zod';
import { toolName } from '../shared/tool-contract.js';

const rule = z.strictObject({
  allow: z.array(toolName).optional(),
  deny: z.array(toolName).optional(),
});
// reuse[task.*] controls the live connection. These options apply only
// within that connection's room, requester, model and authorization scope.
export const taskReuseOptions=z.strictObject({
  catalog:z.boolean(),session:z.boolean(),summary:z.boolean(),
});
export type TaskReuseOptions=z.infer<typeof taskReuseOptions>;
export const taskReuseSettings=z.record(z.string().regex(/^task\.[a-z][a-z0-9_-]{0,39}$/),taskReuseOptions);
export const toolPolicy = z.strictObject({
  outboundReview: z.boolean().optional(),
  taskReuse:taskReuseSettings.optional(),
  reuse:z.record(toolName,z.boolean()).default({}),
  providers: z.record(toolName,z.string().min(1).max(160)).default({}),
  disabled: z.array(toolName).default([]),
  byGroup: z.record(z.string().min(1).max(128), rule).default({}),
  byModel: z.record(z.string().min(1).max(512), rule).default({}),
}).prefault({});
export type ToolPolicy = z.infer<typeof toolPolicy>;
// Keep existing provider/model restrictions when a bridge-qualified route
// is added. A scoped rule may narrow access but cannot undo an older deny.
export function modelRules(policy:ToolPolicy,model:string) {
  const split=model.indexOf('/');
  return [policy.byModel[model],split>=0 && model.includes('/',split+1)
    ? policy.byModel[model.slice(split+1)] : undefined];
}
export function permitted(policy: ToolPolicy, group: string, name: string, model?: string) {
  if ((name==='profile_lookup' || name==='profile_read') && !permitted(policy,group,'recall_memory',model)) return false;
  const rules = [policy.byGroup[group], ...(model ? modelRules(policy,model) : [])];
  return !policy.disabled.includes(name) && rules.every(r => !r?.deny?.includes(name) && (!r?.allow || r.allow.includes(name)));
}
