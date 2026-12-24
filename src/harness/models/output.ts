import { z } from 'zod';
import { BridgeError } from '../../bridge/protocol.js';
import { capabilitySchema } from '../contracts.js';
import { imageHint } from '../image-query.js';
import { scheduleTool } from '../timing.js';

export const reasons = ['直接请求', '被点名', '延续对话', '感兴趣', '群聊问句', '明确要求安静', '普通闲聊'] as const;
const hints = z.array(z.int().min(0).max(63)).max(3).optional().catch(undefined);
export const decisionSchema = z.strictObject({
  focus: z.array(z.int().min(0).max(63)).max(64).optional(),
  profileHints: hints,
  imageQuery: imageHint,
  webQuery: z.string().max(180).nullish().catch(''),
  recentRefs: z
    .array(z.string().regex(/^C\d{2,}$/))
    .max(2)
    .optional()
    .catch(undefined),
  reply: z.boolean(),
  interestScore: z.int().min(0).max(10).optional().catch(undefined),
  continueFrom: z.string().min(1).max(64).optional().catch(undefined),
  topicProgress: z.enum(['new', 'repeat']).optional().catch(undefined),
  needRag: z.boolean(),
  reason: z.enum(reasons).optional().catch(undefined),
});
export const answerSchema = z
  .strictObject({
    profileHints: hints,
    text: z.string().trim().min(1).optional(),
    acceptLookup: z.literal(true).optional(),
    voice: z.boolean().optional(),
    request: capabilitySchema.optional(),
    schedule: scheduleTool.optional(),
    webFetch: z
      .strictObject({
        prompt: z.string().trim().min(1).max(180),
        url: z.string().min(1).max(2048).optional(),
      })
      .optional(),
    draw: z
      .strictObject({
        source: z.int().min(0).max(63),
        mode: z.enum(['generate', 'edit']),
        prompt: z.string().trim().min(1).max(4000),
      })
      .optional(),
  })
  .refine(value => !value.voice ||
    (!!value.text && !value.acceptLookup && !value.schedule && !value.webFetch && !value.request && !value.draw))
  .refine((value) => !value.acceptLookup ||
    (!!value.text && !value.schedule && !value.webFetch && !value.request && !value.draw))
  .refine((value) =>
    value.schedule
      ? !value.webFetch && !value.request && !value.draw && !value.profileHints
      : value.webFetch
        ? !value.request && !value.draw && !value.profileHints
        : !!value.text && !(value.request && value.draw),
  )
  .transform((value) => ({ ...value, text: value.text ?? '' }));

export function structured<T>(text: string, schema: z.ZodType<T>, main = false): T {
  let value: unknown;
  try {
    const json = text.trim().match(/^```(?:json)?\s*(\{[\s\S]*\})\s*```$/i)?.[1] ?? text;
    value = JSON.parse(json);
  } catch {
    throw new BridgeError(
      main ? 'INVALID_MAIN_JSON' : 'INVALID_MODEL_OUTPUT',
      'Model returned invalid JSON.',
    );
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new BridgeError(
      main ? 'INVALID_MAIN_SCHEMA' : 'INVALID_MODEL_OUTPUT',
      'Model output did not match its schema.',
    );
  return parsed.data;
}
