import { z } from 'zod';
import { agentRole,modelSchema } from '../shared/model-contract.js';
import { usageSchema,transportFailure } from '../shared/errors.js';
import { safeFailureCode } from '../shared/model-diagnostics.js';
import { traceId } from './usage-diagnostics.js';

const shortId=z.string().regex(/^[a-f0-9]{12}$/);
export const request=z.strictObject({
  time:z.int().min(0).max(8640000000000000-28800000),durationMs:z.int().nonnegative(),turnId:traceId,
  role:agentRole,task:z.enum(['chat','accepted','finished','full']).optional(),
  phase:z.enum(['gate','initial','followUp','scheduled','schedule','feedback']).optional(),
  sessionTag:shortId.optional(),
  origin:z.strictObject({
    window:z.enum(['group','private','unknown']),scope:shortId,
    trigger:z.enum(['direct','batch','command','memory','scheduled','system']),
    users:z.array(z.string().regex(/^#[a-zA-Z0-9_-]{12}$/)).max(64),
  }).optional(),
  bridge:modelSchema.shape.provider.optional(),provider:modelSchema.shape.provider,model:modelSchema.shape.model,
  attempt:z.int().min(1).max(99),failed:z.boolean(),
  failureCode:z.string().refine(code=>!!safeFailureCode(code)).optional(),
  retryCause:z.string().refine(code=>!!safeFailureCode(code)).optional(),
  retryDelayMs:z.int().nonnegative().optional(),transport:transportFailure.optional(),
  usage:usageSchema,
});
export type UsageRequest=z.infer<typeof request>;

export function readRequest(data:unknown) {
  if (typeof data!=='string') return;
  try {
    return request.safeParse(JSON.parse(data)).data;
  } catch {
    return;
  }
}

export function skippedWarning(count:number) {
  return count ? '已跳过 '+count+' 条损坏的用量记录。' : '';
}
