import { z } from 'zod';
import { repeatSettings } from './repeat-settings.js';
import { localInterest, thresholds } from './interest-policy.js';
import { toolPolicy } from './tool-policy.js';
import { maxParallelRequests, modelSchema } from '../shared/model-contract.js';
import { mediaMaxHours } from '../shared/media.js';
import { type TokenUsage } from '../shared/errors.js';
import { type WebFetchTask, type WebFetchResult, type WebLink, type WebResult } from '../shared/web-contract.js';

import { channelId as id, type Message } from '../shared/channel.js';
export { messageSchema } from '../shared/channel.js';
export type { EmbeddedMessage, AssetRef, Message, Segment, Reply, Delivery, OutputAdapter } from '../shared/channel.js';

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
  // Older local configs may still contain this setting. It no longer delays replies.
  stickerCooldownSeconds:z.int().min(0).max(3600).optional(),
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
  proactiveInterestThreshold: thresholds.shape.proactiveInterestThreshold.default(8),
  continuationInterestThreshold: thresholds.shape.continuationInterestThreshold.default(5),
  directInterestThreshold: thresholds.shape.directInterestThreshold.default(5),
  interestGroups:localInterest.shape.byGroup,
  recentMessages: z.int().min(0).max(100), maxContextChars: z.int().min(1024).max(65536),
  timeoutMs: z.int().min(1).max(300000),
  outputRetries: z.int().min(0).max(3).default(1),
  gateOutputRetries: z.int().min(0).max(3).default(3),
  connectionRetries: z.int().min(0).max(3).default(2),
  profiles: z.record(z.string(), routes),
});
export type Config = z.infer<typeof configSchema>;

export interface ModelRequest {
  role: Role | 'vision' | 'detail' | 'compact' | 'mainCompact' | 'web' | 'mention' | 'personality' | 'outbound';
  webSearch?: true;
  tools?:import('../shared/tool-contract.js').ToolSpec[];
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
  toolCall?: import('../shared/tool-contract.js').ToolCall;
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
  prepareRead?(messages:readonly Message[],target:string):import('./profile-read.js').ProfileReadPlan;
  hasMention?(messages:readonly Message[]):boolean;
  available?(groupId:string,userId:string):boolean;
  topics?(groupId:string,userId:string):TopicOption[] | undefined;
  get(groupId: string, userId: string, level: 0 | 1 | 2, query?: string, recentRefs?:string[], identify?:boolean): Promise<string | undefined>;
  lookup?(groupId:string,userId:string,topic:string):string[] | undefined;
}
export interface IdentityResolver {
  resolve(groupId: string, alias: string): Promise<string[]>;
}
export interface SocialState { lastReplyAt?: number; topic?: string }

export type { StickerChoice, StickerProvider } from './stickers.js';

export interface VoiceProvider {
  available?(): boolean;
  readonly providerIds?: readonly string[];
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
}
