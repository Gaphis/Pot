import { requiresAnswer, interestDecision } from '../topic-interest.js';
import type { TurnData } from '../turn-data.js';
import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { GateOutputError } from '../../shared/model-diagnostics.js';
import { imageHint } from '../image-query.js';

export { reasons } from '../topic-interest.js';
const hints = z.array(z.int().min(0).max(63)).max(3).optional().catch(undefined);
const ambientMode = z.enum(['none','recent','extended']);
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
  context:z.object({
    ambient:ambientMode.optional(),
    mention:z.boolean().optional(),
    memory:z.boolean().optional(),
    vision:z.boolean().optional(),
  }).optional().catch(undefined),
  needMentionContext:z.boolean().optional().catch(undefined),
  ...interestDecision.shape,
  needRag: z.boolean().default(false),
});
export const answerSchema = z.strictObject({
  text:z.string().trim().min(1),
  profileHints:hints,
});
const voluntary = z.union([answerSchema,z.strictObject({silent:z.literal(true)})]);
const privateReply=z.union([answerSchema,z.strictObject({quiet:z.literal(true)}),z.strictObject({defer:z.literal(true)})]);

export function mayStaySilent(input:TurnData) {
  return (input.kind==='batch' || input.kind==='direct') && !requiresAnswer(input) &&
    input.interest?.mode!=='direct' && !input.followUp && !input.scheduled &&
    !input.scheduleFeedback && !input.toolFeedback && !input.web;
}

export function readMainAnswer(text:string,input:TurnData,finalAttempt=false):MainAnswer {
  if (input.privateTurn && !input.followUp && !input.toolFeedback) {
    const result=structured(text,privateReply,true);
    if ('quiet' in result) return {text:'',silent:true};
    if ('defer' in result) return input.privateTurn.canDefer ? {text:'',defer:true} : {text:'可以再说具体一点吗？'};
    return result;
  }
  const value=structured(text,voluntary,true);
  if (!('silent' in value)) return value;
  if (mayStaySilent(input)) return {text:'',silent:true};
  if (!finalAttempt || input.scheduleFeedback)
    throw new BridgeError('INVALID_MAIN_SCHEMA','This turn requires an answer.');
  return {text: input.scheduled || input.followUp || input.toolFeedback
    ? '这次没能整理出可靠的结果。' : '我没太明白，可以再说具体一点吗？'};
}

export type MainAnswer = z.infer<typeof answerSchema> & {silent?:true;defer?:true;tool?: import('../tools.js').Invocation<import('../tools/host.js').ToolHost>};

function readJson(text: string): unknown {
  try {
    const json = text.trim().match(/^```(?:json)?\s*(\{[\s\S]*\})\s*```$/i)?.[1] ?? text;
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function readDecision(text: string, retries = 0) {
  let value = readJson(text);
  if (value === undefined) throw new GateOutputError('json', retries);
  // Older gate prompts sometimes produced a flat ambient hint. Repair
  // only this bounded, read-only setting, never a tool or lookup request.
  if (value && typeof value === 'object' && 'ambient' in value && !('context' in value)) {
    const {ambient, ...rest} = value;
    if (ambientMode.safeParse(ambient).success) value = {...rest, context:{ambient}};
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    // Explicit null is equivalent to omitting these optional hints. Never
    // drop unrecognized keys or coerce reply, indexes or action choices.
    const fields=value as Record<string,unknown>;
    for (const name of ['focus','defer','needRag']) if (fields[name]===null) delete fields[name];
  }
  const parsed = decisionSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  const field = first?.path[0];
  if (field === 'reply' || field === 'focus' || field === 'defer' || field === 'needRag')
    throw new GateOutputError(field, retries);
  throw new GateOutputError(first?.code === 'unrecognized_keys' ? 'extra' : 'schema', retries);
}

export function structured<T>(text: string, schema: z.ZodType<T>, main = false): T {
  const value = readJson(text);
  if (value === undefined) {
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
