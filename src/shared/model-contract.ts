import { z } from 'zod';

export const provider = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).refine(s=>!Object.hasOwn(Object.prototype,s));
export const modelSchema = z.strictObject({
  provider, model: z.string().min(1).max(200),
  reasoning: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  maxTokens: z.int().min(1).max(8192).default(1024),
});
export const target=modelSchema.extend({reasoning:modelSchema.shape.reasoning.unwrap()});
export type ModelTarget=z.infer<typeof target> & {bridge?:string};
export function modelKey(model:Pick<ModelTarget,'bridge'|'provider'|'model'>) {
  return (model.bridge ? model.bridge+'/' : '')+model.provider+'/'+model.model;
}
export const maxFrameBytes = 4 * 1024 * 1024;
export const defaultConnectionTimeoutMs=60_000;
export const connectionTimeout=z.int().min(1).max(300_000).default(defaultConnectionTimeoutMs);
export const maxParallelRequests = 4;
// Chat, delegated jobs, media preparation and both drawing captions
// have independent schedulers. Each can have one Pi call per running job.
export const maxBackgroundRequests = 2;
export const maxVisionRequests = 2;
// Fixed wire ceiling; the live scheduler limits below it can change without
// restarting the bridge. Both background classes leave space for chat.
export const workerCeiling=8;
export const mediaCeiling=4;
export const maxBridgeRequests = maxParallelRequests + 2*workerCeiling + mediaCeiling + 2;
// The bridge publishes model metadata only. Credentials and OAuth never cross JSONL.
export const agentRole=z.enum(['main','interest','memory','rag','vision','detail','compact','mainCompact','draw','web','personality','outbound','stt','task']);
export type AgentRole=z.infer<typeof agentRole>;
export const thinkingLevel=z.enum(['off','minimal','low','medium','high','xhigh','max']);
// A level-only assignment follows changes to the inherited model.
export const agentAssignments=z.partialRecord(agentRole,z.union([
  modelSchema.pick({provider:true,model:true}).extend({thinkingLevel:thinkingLevel.optional()}),
  z.strictObject({thinkingLevel}),
]));
export type AgentAssignments=z.infer<typeof agentAssignments>;
export const inheritFrom:Partial<Record<AgentRole,AgentRole>>={
  compact:'interest',mainCompact:'main',detail:'vision',draw:'main',web:'main',task:'main',personality:'main',outbound:'interest',
};
export const bridgeTarget = modelSchema.omit({maxTokens:true}).extend({
  reasoning:modelSchema.shape.reasoning.unwrap(),ready:z.boolean(),images:z.boolean(),search:z.boolean(),
  imageGeneration:z.literal(true).optional(),
  tools:z.boolean().optional(),sessionCache:z.boolean().optional(),audioInput:z.boolean().optional(),
  drawingPlugin:provider.optional(),searchPlugin:provider.optional(),
});
export const bridgeSelection=bridgeTarget.extend({agents:z.partialRecord(agentRole,bridgeTarget).optional()});
export type BridgeTarget=z.infer<typeof bridgeTarget> & {bridge?:string};
export type BridgeSelection=z.infer<typeof bridgeSelection>;
export function targetFor(selection:BridgeSelection,role:AgentRole):BridgeTarget {
  const {agents,...defaults}=selection;
  if (role==='stt' && !agents?.stt) return {provider:'unconfigured',model:'unconfigured',
    reasoning:'none',ready:false,images:false,search:false};
  const parent=inheritFrom[role];
  return agents?.[role] ?? (parent && agents?.[parent]) ?? defaults;
}
export const maxImageBatch = 8;
export type Provider = z.infer<typeof provider>;
