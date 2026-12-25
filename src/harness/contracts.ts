import { z } from 'zod';
import { repeatSettings } from './repeat-settings.js';
import { toolPolicy } from './tools.js';
import { maxParallelRequests, mediaMaxHours, modelSchema, type TokenUsage, type WebFetchTask, type WebFetchResult, type WebLink, type WebResult } from '../bridge/protocol.js';

const id = z.string().min(1).max(128);
const messageId = z.string().min(1).max(512);
const path = z.string().max(96).regex(/^\d+(?:\.\d+)*$/);
const embedded = z.strictObject({
  path, kind:z.enum(['message','forward','quote']), sender:z.string().max(96).optional(),
  text:z.string().max(131072),
});
export type EmbeddedMessage = z.infer<typeof embedded>;
const asset = z.strictObject({
  id: z.string().min(1).max(520), kind: id,
  description: z.string().max(480).optional(), quoted: z.literal(true).optional(), path:path.optional(),
});
export type AssetRef = z.infer<typeof asset>;

export const messageSchema = z.strictObject({
  groupId: id, id: messageId, userId: id, timestamp: z.int().nonnegative().default(Date.now),
  embedded:z.array(embedded).max(128).optional(), clipped:z.literal(true).optional(),
  senderName: z.string().min(1).max(96).optional(),
  unresolvedQuote:z.literal(true).optional(),
  // Normalization removed part of the original QQ message.
  noRepeat: z.literal(true).optional(),
  text: z.string().default(''), replyToId: messageId.optional(),
  // The inbound trigger behind a quoted, confirmed bot reply. Host routing only.
  quoteSourceId: messageId.optional(),
  mentionedBot: z.boolean().default(false), explicit: z.boolean().default(false),
  isSelf: z.boolean().default(false), attachments: z.array(asset).max(32).default([]),
}).refine(m => m.text.trim() !== '' || m.attachments.length > 0);
export type Message = z.infer<typeof messageSchema>;
export type Trigger = 'command' | 'direct' | 'batch' | 'memory';

const target = modelSchema.extend({
  reasoning: modelSchema.shape.reasoning.unwrap(),
});
const routes = z.strictObject({ main: target, interest: target, rag: target, memory: target });
export type Role = keyof z.infer<typeof routes>;
export type ModelTarget = z.infer<typeof target>;
const phrase = z.string().trim().min(1).max(64);
// Older manifests also contained an extracted name and topic list. Keep
// accepting them on read, but only the static repeater needs a local policy.
const participation = z.strictObject({
  quiet: z.array(phrase).max(20),
  name: phrase.optional(),
  topics: z.array(z.strictObject({
    name: phrase, keywords: z.array(phrase).min(1).max(20),
  })).max(12).optional(),
}).transform(({ quiet }) => ({ quiet }));

export const personaSchema = z.strictObject({
  persona: z.string().min(1).max(8192),
  participation: participation.optional(),
});
export const mentionDailyRequests = z.int().min(0).max(10000);
const profileRefresh = z.strictObject({
  hours: z.int().min(1).max(168).default(6),
  retentionDays: z.int().min(1).max(90).default(7),
  recentDays: z.int().min(1).max(90).default(7),
  mentionDailyRequests: mentionDailyRequests.optional(),
  // Accept existing installations without applying any legacy delay or model budget.
  dailyCalls: mentionDailyRequests.optional(),
  mergeSeconds: z.int().min(1).max(3600).optional(),
  cooldownMinutes: z.int().min(1).max(1440).optional(),
}).transform(({ hours, retentionDays, recentDays, mentionDailyRequests, dailyCalls }) => ({
  hours, retentionDays, recentDays, mentionDailyRequests: mentionDailyRequests ?? dailyCalls ?? 8,
}));

export const configSchema = personaSchema.extend({
  botId: id,
  tools: toolPolicy,
  repeat: repeatSettings,
  windowMs: z.int().min(1).max(60000), maxBatch: z.int().min(1).max(64),
  directWindowMs: z.int().min(0).max(60000).default(3000),
  maxDirectWaitMs: z.int().min(1).max(60000).default(9000),
  maxWaitMs: z.int().min(1).max(300000).default(15000),
  scheduling: z.strictObject({
    parallelGroups: z.int().min(1).max(maxParallelRequests).default(maxParallelRequests),
    maxBatchAgeMs: z.int().min(1000).max(600000).default(60000),
  }).prefault({}),
  profileRefresh: profileRefresh.prefault({}),
  // Existing archives are retained until an operator opts into expiration.
  groupArchive: z.strictObject({
    retentionDays: z.int().min(0).max(3650).default(0),
  }).prefault({}),
  drawing:z.strictObject({
    maxWaiting:z.int().min(0).max(100),cooldownSeconds:z.int().min(0).max(3600),
  }).default({maxWaiting:5,cooldownSeconds:60}),
  imageCache: z.strictObject({
    maxMiB: z.int().min(32).max(4096), hours: z.int().min(1).max(720).transform(h => Math.min(h, mediaMaxHours)),
    maxFiles: z.int().min(1).max(10000),
  }).default({ maxMiB: 256, hours: mediaMaxHours, maxFiles: 2048 }),
  // Soft request windows, independent of the full timeline's token ceiling.
  historyWindowKiB: z.strictObject({
    interest: z.int().min(0).max(4096).default(48),
    main: z.int().min(0).max(4096).default(64),
    mention: z.int().min(0).max(4096).default(12),
  }).prefault({}),
  mainContextTokens: z.int().min(2048).max(256000).default(256000),
  gateContextTokens: z.int().min(2048).max(256000).default(256000),
  proactiveInterestThreshold: z.int().min(0).max(10).default(8),
  continuationInterestThreshold: z.int().min(1).max(10).default(5),
  directInterestThreshold: z.int().min(0).max(10).default(5),
  recentMessages: z.int().min(0).max(100), maxContextChars: z.int().min(1024).max(65536),
  timeoutMs: z.int().min(1).max(300000),
  outputRetries: z.int().min(0).max(3).default(1),
  profiles: z.record(z.string(), routes),
});
export type Config = z.infer<typeof configSchema>;

export interface ModelRequest {
  role: Role | 'vision' | 'detail' | 'compact' | 'mainCompact' | 'web' | 'mention' | 'personality' | 'outbound';
  webSearch?: true;
  tools?:import('../bridge/protocol.js').ToolSpec[];
  onProgress?: () => void;
  cacheSessionId?:string;
  // Host-generated boundaries within the serialized, time-scoped messages.
  historyLayout?: { past: number; linked: number };
  imageSha256?: string | string[];
  // Transient generated image, never serialized into a bridge frame.
  drawing?:Buffer;
  system: string;
  content: string;
  signal: AbortSignal;
  timeoutMs: number;
}
export interface ModelResult {
  text: string;
  toolCall?: import('../bridge/protocol.js').ToolCall;
  declaredTools?: string[];
  // Local comparison only. The provider's reported cache reads remain authoritative.
  historyPrefix?: { blocks: number; matched?: number; settingsChanged?: boolean };
  sources?: WebLink[];
  samples?: number;
  usage?: TokenUsage;
}
export interface ModelProvider {
  readonly drawingInput?: boolean;
  readonly ready?: boolean;
  webFetch?(task: WebFetchTask, signal: AbortSignal): Promise<WebFetchResult>;
  search?(query: string, signal: AbortSignal): Promise<WebResult[]>;
  complete(request: ModelRequest, target: ModelTarget): Promise<ModelResult>;
  generate?(model:string,prompt:string,original:Buffer|undefined,signal:AbortSignal,sessionId?:string):Promise<{image:Buffer;usage?:TokenUsage}>;
  listModels?(provider:ModelTarget['provider'],signal:AbortSignal):Promise<string[]>;
}

export interface Evidence { text: string; sourceIds: string[] }
export interface MemoryWriter {
  propose(groupId: string, proposal: Evidence): Promise<void>;
}
export interface SearchBackend {
  available?(groupId:string):boolean;
  search(groupId: string, query: string, signal: AbortSignal): Promise<Evidence[]>;
}
export interface EmbeddingProvider { embed(text: string): Promise<number[]> }
export interface TopicOption {ref:string;topic:string}
export interface ProfileStore {
  available?(groupId:string,userId:string):boolean;
  topics?(groupId:string,userId:string):TopicOption[] | undefined;
  get(groupId: string, userId: string, level: 0 | 1 | 2, query?: string, recentRefs?:string[]): Promise<string | undefined>;
}
export interface IdentityResolver {
  resolve(groupId: string, alias: string): Promise<string[]>;
}
export interface SocialState { lastReplyAt?: number; topic?: string }

export type Segment =
  | { type: 'text'; text: string }
  | { type: 'asset'; asset: AssetRef }
  | { type: 'image'; data: Buffer }
  | { type: 'voice'; data: Buffer; transcript?: string };
export interface VoiceProvider {
  available?(): boolean;
  readonly providerIds?: readonly string[];
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
}
export type Reply = {
  groupId: string;
  repeat?: true;
  sourceIds: string[];
  segments: Segment[];
} & ({proactive?:false;replyToId:string;sequence?:1|2;reference?:string} |
     {proactive:true;replyToId?:never;sequence?:never;reference?:never});
export interface Delivery { id:string; reference?:string; voiceFallback?:true }
export interface OutputAdapter { send(reply: Reply, signal: AbortSignal, beforeDelivery?:()=>void): Promise<void | Delivery> }
