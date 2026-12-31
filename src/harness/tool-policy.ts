import { modelKey, type ModelTarget } from '../shared/model-contract.js';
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
type Target=Pick<ModelTarget,'bridge'|'provider'|'model'>;
export type PolicyModel=Target|string;
type Routes={mainTarget?:Target;taskTarget?:Target;mainModelKey:string;taskModelKey:string};
export function toolModel(routes:Routes,role:'main'|'task'='main'):PolicyModel {
  return role==='task' ? routes.taskTarget??routes.taskModelKey : routes.mainTarget??routes.mainModelKey;
}

// A bare key has no unambiguous bridge boundary: a model ID may contain
// slashes. Only derive the inherited rule from an explicit bridge target.
export function modelRules(policy:ToolPolicy,model:PolicyModel) {
  if (typeof model==='string') return [policy.byModel[model]];
  const rules=[policy.byModel[modelKey(model)]];
  if (model.bridge) rules.push(policy.byModel[modelKey({provider:model.provider,model:model.model})]);
  return rules;
}
export function permitted(policy: ToolPolicy, group: string, name: string, model?: PolicyModel) {
  if (name==='group_recap' && !permitted(policy,group,'history_exact',model)) return false;
  if (name==='page_watch' && !permitted(policy,group,'web_research',model)) return false;
  if (name==='topic_summary' && !permitted(policy,group,'history_fuzzy',model)) return false;
  if ((name==='profile_lookup' || name==='profile_read') && !permitted(policy,group,'recall_memory',model)) return false;
  const rules = [policy.byGroup[group], ...(model ? modelRules(policy,model) : [])];
  return !policy.disabled.includes(name) && rules.every(r => !r?.deny?.includes(name) && (!r?.allow || r.allow.includes(name)));
}
