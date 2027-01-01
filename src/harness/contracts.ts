import { taskLimits } from './tasks/limits.js';
import { z } from 'zod';
import { repeatSettings } from './repeat-settings.js';
import { localInterest, thresholds } from './interest-policy.js';
import { toolPolicy } from './tool-policy.js';
import { connectionTimeout,maxParallelRequests, target } from '../shared/model-contract.js';
import { mediaMaxHours } from '../shared/media.js';
export type { ModelRequest,ModelProvider,ModelResult } from '../shared/bridge-contract.js';

import { channelId as id, type Message } from '../shared/channel.js';
export { messageSchema } from '../shared/channel.js';
export type { EmbeddedMessage, AssetRef, Message, Segment, Reply, Delivery, OutputAdapter } from '../shared/channel.js';

export type Trigger = 'command' | 'direct' | 'batch' | 'memory';

const routes = z.strictObject({ main: target, interest: target, rag: target, memory: target });
export type Role = keyof z.infer<typeof routes>;
export type { ModelTarget } from '../shared/model-contract.js';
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

export const historyWindows = z.strictObject({
  interest: z.int().min(0).max(4096).default(48),
  main: z.int().min(0).max(4096).default(64),
  ambient: z.int().min(0).max(16).default(4),
});

export const configSchema = personaSchema.extend({
  botId: id,
  qqMarkdownCards:z.boolean().default(true),
  tools: toolPolicy,
  background:taskLimits.prefault({}),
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
    maxFiles: z.int().optional(), // Accepted for old local files. Retention no longer depends on count.
  }).default({ maxMiB: 256, hours: mediaMaxHours }),
  // Soft request windows, independent of the full timeline's token ceiling.
  ambientMinutes: z.int().min(1).max(30).default(15),
  historyWindowKiB: historyWindows.extend({
    mention: z.int().min(0).max(4096).optional(), // pre-migration config only
  }).transform(({mention,...windows})=>windows).prefault({}),
  mainContextTokens: z.int().min(2048).max(256000).default(256000),
  gateContextTokens: z.int().min(2048).max(256000).default(256000),
  proactiveInterestThreshold: thresholds.shape.proactiveInterestThreshold.default(8),
  continuationInterestThreshold: thresholds.shape.continuationInterestThreshold.default(5),
  directInterestThreshold: thresholds.shape.directInterestThreshold.default(5),
  interestGroups:localInterest.shape.byGroup,
  recentMessages: z.int().min(0).max(100), maxContextChars: z.int().min(1024).max(65536),
  timeoutMs: z.int().min(1).max(300000).default(60000),
  connectionTimeoutMs:connectionTimeout,
  outputRetries: z.int().min(0).max(3).default(1),
  gateOutputRetries: z.int().min(0).max(3).default(3),
  connectionRetries: z.int().min(0).max(3).default(2),
  profiles: z.record(z.string(), routes),
});
export type Config = z.infer<typeof configSchema>;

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
  topics?(groupId:string,userId:string,sources?:Map<string,readonly string[]>):TopicOption[] | undefined;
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
