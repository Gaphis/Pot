import { z } from 'zod';

const id = z.string().min(1).max(128);
const provider = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).refine(s=>!Object.hasOwn(Object.prototype,s));
export const modelSchema = z.strictObject({
  provider, model: z.string().min(1).max(200),
  reasoning: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  maxTokens: z.int().min(1).max(8192).default(1024),
});
export const maxFrameBytes = 4 * 1024 * 1024;
export const maxVoiceBytes = 6 * 1024 * 1024;
export const mediaMaxHours = 7 * 24;
export const mediaMaxAge = mediaMaxHours * 3600000;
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
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const webQuery = z.string().trim().min(1).max(180)
  .refine(q=>!/[\p{Cc}\p{Cf}]|@|:\/\/|\bsk-[\w-]{8,}|(?:token|secret|api[_-]?key|rkey)\s*[:=]|\d{8,}|[a-f0-9]{24,}/iu.test(q));
// Validate both the initial URL and every redirect. DNS checks happen on
// the connection itself, after this syntactic check.
export const publicPage = z.string().max(2048).refine(raw=>{
  if (!/^https?:\/\//i.test(raw) || /[\s\\\p{Cc}\p{Cf}]/u.test(raw) || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  // URL normalizes the scheme's default port to ''. Only allow the two
  // common alternate web ports, with matching protocols.
  if (u.port && u.port !== (u.protocol==='https:' ? '8443' : '8080')) return false;
  if (u.username || u.password || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ||
      /(?:^|\.)(?:local|localhost|internal|lan|home|arpa|onion|invalid|test)$/i.test(u.hostname)) return false;
  if (/(?:^|\.)(?:qpic\.cn|qlogo\.cn|multimedia\.nt\.qq\.com\.cn)$/i.test(u.hostname)) return false;
  try {
    // Exempt a small set of literal documentation filters, never an
    // arbitrary short authorization code. Check every other value as before.
    const inspected=decodeURIComponent(raw).replace(
      /([?&])(?:code=(?:[1-5]\d{2}|(?:ERR|HTTP)_[A-Z0-9_]{1,48})|auth=(?:oauth2?|basic|none))(?=[&#]|$)/g,'$1');
    return !/(?:token|api.?key|secret|password|auth|signature|rkey|skey|session|access.?key|cookie|ticket|[?&](?:key|sig|code))=|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{8,}|[\p{Cc}\p{Cf}]/iu.test(inspected);
  } catch { return false; }
}).transform(raw=>{const u=new URL(raw);u.hash='';return u.href;}).pipe(z.string().max(2048));
export const webLinks = z.array(z.object({title:z.string().min(1).max(180),url:publicPage})).max(6);
export type WebLink = z.infer<typeof webLinks>[number];
const webFormat = z.enum(['markdown','text','html']);
const hosts=z.array(z.string().max(253).regex(/^[a-z0-9.-]+$/)).min(1).max(10);
export const webFetchTask = z.strictObject({
  allowedHosts:hosts.optional(),
  stopAtHosts:hosts.optional(),
  url: publicPage, format: webFormat.optional(), timeout: z.int().min(1).max(60).optional(),
});
export type WebFetchTask = z.infer<typeof webFetchTask>;
export const webResult = z.object({
  title:z.string().min(1).max(180),
  url:z.string().max(2048).refine(s=>{
    if (!URL.canParse(s)) return false;
    const u=new URL(s);
    return ['https:','http:'].includes(u.protocol) && !u.username && !u.password &&
      u.hostname.includes('.') && !/^[\d.]+$|\.local$|\.localhost$/i.test(u.hostname);
  }),
  date:z.string().max(32).optional(), summary:z.string().min(1).max(600),
});
export const webResults = z.array(webResult).max(6);
export type WebResult = z.infer<typeof webResult>;
export const webFetchResult = z.strictObject({
  url:publicPage, format:webFormat, title:z.string().max(180), contentType:z.string().max(120),
  content:z.string().max(48000), truncated:z.boolean(), resolvedOnly:z.literal(true).optional(),
}).refine(result=>result.resolvedOnly ? !result.content : !!result.content);
export type WebFetchResult = z.infer<typeof webFetchResult>;
const search = z.strictObject({query:webQuery,timeoutMs:z.int().min(1).max(30000).default(10000)});
const draw = z.strictObject({
  sessionId:z.uuidv4().optional(),
  model:modelSchema.shape.model,prompt:z.string().trim().min(1).max(12000),
  imageSha256:digest.optional(),timeoutMs:z.int().min(1).max(300000).default(300000),
});
export type DrawParams=z.infer<typeof draw>;
export const toolName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
export const toolSpecSchema = z.strictObject({
  name: toolName,
  description: z.string().min(1).max(1024),
  parameters: z.looseObject({type:z.literal('object')}),
});
export const maxTurnTools = 16;
export const toolSpecs = z.array(toolSpecSchema).min(1).max(maxTurnTools)
  .refine(list => new Set(list.map(t => t.name)).size === list.length);
export const toolCallSchema = z.strictObject({
  name: toolName, arguments: z.record(z.string(),z.unknown()),
});
export type ToolSpec = z.infer<typeof toolSpecSchema>;
export type ToolCall = z.infer<typeof toolCallSchema>;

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

export type Provider = z.infer<typeof provider>;
export type Completion = z.infer<typeof completion>;

const tokens = z.int().nonnegative();
// Pi's input excludes both cache reads and writes. Output includes reasoning.
export const usageSchema = z.object({
  input: tokens, output: tokens,
  cacheRead: tokens.optional(), cacheWrite: tokens.optional(),
  totalTokens: tokens.optional(), cacheReported: z.boolean().optional(),
});
export type TokenUsage = z.infer<typeof usageSchema>;

export class BridgeError extends Error {
  readonly code: string;
  readonly usage?: TokenUsage;

  constructor(code: string, message: string, usage?: TokenUsage) {
    super(message);
    this.code = code;
    this.usage = usage;
  }
}
