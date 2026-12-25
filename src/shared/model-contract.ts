import { z } from 'zod';

export const provider = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).refine(s=>!Object.hasOwn(Object.prototype,s));
export const modelSchema = z.strictObject({
  provider, model: z.string().min(1).max(200),
  reasoning: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  maxTokens: z.int().min(1).max(8192).default(1024),
});
export const maxFrameBytes = 4 * 1024 * 1024;
export const maxParallelRequests = 4;
// Chat, delegated jobs, automatic image descriptions and both drawing captions
// have independent schedulers. Each can have one Pi call per running job.
export const maxBackgroundRequests = 2;
export const maxVisionRequests = 2;
export const maxMentionRequests = 4;
export const maxBridgeRequests = maxParallelRequests + maxBackgroundRequests + maxVisionRequests + maxMentionRequests + 2;
// The bridge publishes model metadata only. Credentials and OAuth never cross JSONL.
export const agentRole=z.enum(['main','interest','memory','rag','vision','detail','compact','mainCompact','draw','web','mention','personality','outbound']);
export type AgentRole=z.infer<typeof agentRole>;
export const thinkingLevel=z.enum(['off','minimal','low','medium','high','xhigh','max']);
// A level-only assignment follows changes to the inherited model.
export const agentAssignments=z.partialRecord(agentRole,z.union([
  modelSchema.pick({provider:true,model:true}).extend({thinkingLevel:thinkingLevel.optional()}),
  z.strictObject({thinkingLevel}),
]));
export type AgentAssignments=z.infer<typeof agentAssignments>;
export const inheritFrom:Partial<Record<AgentRole,AgentRole>>={
  compact:'interest',mainCompact:'main',detail:'vision',draw:'main',web:'main',mention:'interest',personality:'main',outbound:'interest',
};
const piTarget = modelSchema.omit({maxTokens:true}).extend({
  reasoning:modelSchema.shape.reasoning.unwrap(),ready:z.boolean(),images:z.boolean(),search:z.boolean(),
  imageGeneration:z.literal(true).optional(),
});
export const piSelection=piTarget.extend({agents:z.partialRecord(agentRole,piTarget).optional()});
export type PiSelection=z.infer<typeof piSelection>;
export function piTargetFor(selection:PiSelection,role:AgentRole):z.infer<typeof piTarget> {
  const {agents,...defaults}=selection;
  const parent=inheritFrom[role];
  return agents?.[role] ?? (parent && agents?.[parent]) ?? defaults;
}
export const maxImageBatch = 8;
export type Provider = z.infer<typeof provider>;
