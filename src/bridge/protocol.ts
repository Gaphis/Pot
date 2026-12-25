import { z } from 'zod';
import { webQuery, webFetchTask } from '../shared/web-contract.js';
import { toolSpecs } from '../shared/tool-contract.js';
import { agentRole, maxFrameBytes, maxImageBatch, modelSchema, provider } from '../shared/model-contract.js';
export * from '../shared/model-contract.js';
export { mediaMaxAge, mediaMaxHours, maxVoiceBytes } from '../shared/media.js';
export * from '../shared/web-contract.js';
export * from '../shared/tool-contract.js';
export * from '../shared/errors.js';

const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const search = z.strictObject({query:webQuery,timeoutMs:z.int().min(1).max(30000).default(10000)});
const draw = z.strictObject({
  sessionId:z.uuidv4().optional(),
  model:modelSchema.shape.model,prompt:z.string().trim().min(1).max(12000),
  imageSha256:digest.optional(),timeoutMs:z.int().min(1).max(300000).default(300000),
});
export type DrawParams=z.infer<typeof draw>;
const completion = modelSchema.extend({
  role:agentRole.optional(),
  webSearch:z.literal(true).optional(),
  tools: toolSpecs.optional(),
  sessionId:z.uuidv4().optional(),
  jsonObject: z.boolean().optional(),
  captionId: z.uuidv4().optional(),
  imageSha256: z.union([digest, z.array(digest).min(2).max(maxImageBatch)
    .refine(items => new Set(items).size === items.length)]).optional(),
  system: z.string().max(65536).optional(),
  messages: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(maxFrameBytes),
  })).min(1).max(128),
  timeoutMs: z.int().min(1).max(300000).default(30000),
});

export const requestSchema = z.discriminatedUnion('method', [
  z.strictObject({ id, method: z.literal('hello') }),
  z.strictObject({ id, method: z.literal('selection') }),
  z.strictObject({ id, method: z.literal('models'), params: z.strictObject({ provider }) }),
  z.strictObject({ id, method: z.literal('complete'), params: completion }),
  z.strictObject({ id, method: z.literal('draw'), params: draw }),
  z.strictObject({ id, method: z.literal('search'), params: search }),
  z.strictObject({ id, method: z.literal('webfetch'), params: webFetchTask }),
  z.strictObject({ id, method: z.literal('cancel'), params: z.strictObject({ id }) }),
]);

export type Completion = z.infer<typeof completion>;
