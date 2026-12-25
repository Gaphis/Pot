import { requiresAnswer } from '../chat/topic-interest.js';
import type { ContextInput } from '../agents.js';
import { z } from 'zod';
import { BridgeError } from '../../bridge/protocol.js';
import { imageHint } from '../image-query.js';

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
  defer: z.boolean().optional(),
  reply: z.boolean(),
  interestScore: z.int().min(0).max(10).optional().catch(undefined),
  continueFrom: z.string().min(1).max(64).optional().catch(undefined),
  topicProgress: z.enum(['new', 'repeat']).optional().catch(undefined),
  needRag: z.boolean().default(false),
  reason: z.enum(reasons).optional().catch(undefined),
});
export const answerSchema = z.strictObject({
  text:z.string().trim().min(1),
  profileHints:hints,
});
const voluntary = z.union([answerSchema,z.strictObject({silent:z.literal(true)})]);

export function mayStaySilent(input:ContextInput) {
  return (input.kind==='batch' || input.kind==='direct') && !requiresAnswer(input) &&
    input.interest?.mode!=='direct' && !input.followUp && !input.scheduled &&
    !input.scheduleFeedback && !input.toolFeedback && !input.web;
}

export function readMainAnswer(text:string,input:ContextInput,finalAttempt=false):MainAnswer {
  const value=structured(text,voluntary,true);
  if (!('silent' in value)) return value;
  if (mayStaySilent(input)) return {text:'',silent:true};
  if (!finalAttempt || input.scheduleFeedback)
    throw new BridgeError('INVALID_MAIN_SCHEMA','This turn requires an answer.');
  return {text: input.scheduled || input.followUp || input.toolFeedback
    ? '这次没能整理出可靠的结果。' : '我没太明白，可以再说具体一点吗？'};
}

export type MainAnswer = z.infer<typeof answerSchema> & {silent?:true;tool?: import('../tools.js').Invocation<import('../main-tools.js').MainActions>};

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
