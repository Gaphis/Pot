import { z } from 'zod';

export interface ChannelCapabilities {
  readonly scopeKind: 'group' | 'private' | 'unknown';
  readonly voice: boolean;
  readonly repeat: boolean;
  readonly maskSender: boolean;
  readonly passiveWindowMs?: number;
}

function scope(scopeKind:ChannelCapabilities['scopeKind'], official=false):ChannelCapabilities {
  return Object.freeze({
    scopeKind,voice:official,repeat:official && scopeKind==='group',maskSender:official,
    passiveWindowMs:official ? (scopeKind==='group' ? 300_000 : 3_600_000) : undefined,
  });
}

const qqGroup=scope('group',true), qqPrivate=scope('private',true);
const group=scope('group'), direct=scope('private'), unknown=scope('unknown');
const unidentifiedQQ=Object.freeze({...unknown,maskSender:true});

// The host's routed ID is authoritative, even for older records without metadata.
export function channelFor(id:string):ChannelCapabilities {
  const [platform,account,kind,peer,extra]=id.split(':',5);
  if (!account || !peer || extra!==undefined) return platform==='qq' ? unidentifiedQQ : unknown;
  if (platform==='qq') return kind==='group' ? qqGroup : kind==='friend' ? qqPrivate : unidentifiedQQ;
  if (platform==='ob11') return kind==='group' ? group : kind==='private' ? direct : unknown;
  return unknown;
}

export const isGroup=(id:string)=>channelFor(id).scopeKind==='group';
export interface ImageSource { id:string; url:string; size?:number }
export interface MessageReferences { current?:string; parent?:string }
export type SenderInfo = {
  documents?:import('./documents.js').DocumentSource[];
  audioCount?: number;
  replyIndex?:string;
  refs?: MessageReferences;
  targets?: string[];
  ambiguousTarget?: boolean;
  username?: string;
  card?: string;
  role?: 'owner' | 'admin' | 'member';
  avatar?: boolean;
};

export const channelId = z.string().min(1).max(128);
const id = channelId;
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
  scopeKind:z.enum(['group','private']).optional(),
  groupId: id, id: messageId, userId: id, timestamp: z.int().nonnegative().default(Date.now),
  embedded:z.array(embedded).max(128).optional(), clipped:z.literal(true).optional(),
  senderName: z.string().min(1).max(96).optional(),
  unresolvedQuote:z.literal(true).optional(),
  // Normalization removed part of the original QQ message.
  noRepeat: z.literal(true).optional(),
  sticker: z.literal(true).optional(),
  text: z.string().default(''), replyToId: messageId.optional(),
  // The inbound trigger behind a quoted, confirmed bot reply. Host routing only.
  quoteSourceId: messageId.optional(),
  mentionedBot: z.boolean().default(false), explicit: z.boolean().default(false),
  isSelf: z.boolean().default(false), attachments: z.array(asset).max(32).default([]),
})
  .refine(m => !m.scopeKind || m.scopeKind === channelFor(m.groupId).scopeKind)
  .refine(m => m.text.trim() !== '' || m.attachments.length > 0);
export type Message = z.infer<typeof messageSchema>;
export type Segment =
  | import('./documents.js').DocumentSegment
  | { type: 'text'; text: string }
  | { type: 'asset'; asset: AssetRef }
  | { type: 'image'; data: Buffer; sticker?:{digest:string;description:string} }
  | { type: 'voice'; data: Buffer; transcript?: string };
export type Reply = {
  groupId: string;
  repeat?: true;
  sourceIds: string[];
  segments: Segment[];
} & ({proactive?:false;replyToId:string;sequence?:1|2;reference?:string} |
     {proactive:true;replyToId?:never;sequence?:never;reference?:never});
export interface Delivery { id:string; reference?:string; voiceFallback?:true }
export interface OutputAdapter { send(reply: Reply, signal: AbortSignal, beforeDelivery?:()=>void): Promise<void | Delivery> }
