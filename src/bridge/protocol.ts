import { imageRegion, previewEdge } from '../shared/vision-input.js';
import { z } from 'zod';
import { webQuery, webFetchTask } from '../shared/web-contract.js';
import { toolSpecs,taskStep } from '../shared/tool-contract.js';
import { agentRole, connectionTimeout, maxFrameBytes, maxImageBatch, modelSchema, provider } from '../shared/model-contract.js';
export * from '../shared/model-contract.js';
// Legacy wire names for the independently distributed Pi worker.
export { bridgeSelection as piSelection, targetFor as piTargetFor, type BridgeSelection as PiSelection } from '../shared/model-contract.js';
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
  taskSteps:z.array(taskStep).max(24).optional(),
  sessionId:z.uuidv4().optional(),
  jsonObject: z.boolean().optional(),
  previewEdge:previewEdge.optional(),
  region:imageRegion.optional(),
  imagePlugin:z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
  audioPlugin:z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
  audioPcm:z.string().min(4).max(2560000).pipe(z.base64()).optional(),
  captionId: z.uuidv4().optional(),
  imageSha256: z.union([digest, z.array(digest).min(2).max(maxImageBatch)
    .refine(items => new Set(items).size === items.length)]).optional(),
  system: z.string().max(65536).optional(),
  messages: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(maxFrameBytes),
  })).min(1).max(128),
  timeoutMs: z.int().min(1).max(300000).default(60000),
  connectionTimeoutMs:connectionTimeout.optional(),
}).refine(p=>p.previewEdge===undefined || (p.role==='vision' && typeof p.imageSha256==='string' && !p.captionId))
.refine(p=>!p.region || (p.role==='detail' && typeof p.imageSha256==='string' && !p.captionId))
.refine(p=>p.role==='task' ?
  !p.imageSha256 && !p.webSearch && !p.captionId && !p.jsonObject && p.messages.length===1 &&
  p.messages[0]?.role==='user' && new Set(p.taskSteps?.map(s=>s.id)).size===(p.taskSteps?.length??0)
  : !p.taskSteps).refine(p=>!p.imagePlugin || !!p.imageSha256).refine(p=>p.role==='stt' ? !!p.audioPlugin && !!p.audioPcm && !p.imageSha256 && !p.captionId && !p.tools &&
  !p.sessionId && !p.jsonObject && !p.webSearch && p.messages.length===1 && p.messages[0]?.role==='user'
  : p.audioPcm===undefined && p.audioPlugin===undefined);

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
