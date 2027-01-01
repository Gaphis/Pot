import { GroupActivity } from './group-activity.js';
import { z } from 'zod';
import { ParsedCard } from './cards.js';

export interface ChannelCapabilities {
  readonly scopeKind: 'group' | 'private' | 'unknown';
  readonly voice: boolean;
  readonly repeat: boolean;
  readonly maskSender: boolean;
  readonly passiveWindowMs?: number;
  readonly mentions?: 'segments'|'sender';
  readonly multipleStickers?: boolean;
  readonly resolveQuotes?: boolean;
  readonly privateQuotes?: boolean;
  readonly forwards?: boolean;
}

type Route=ChannelCapabilities & {scopeKind:'group'|'private'};
const unknown:ChannelCapabilities=Object.freeze({scopeKind:'unknown',voice:false,repeat:false,maskSender:false});
const channels=new Map<string,{routes:Map<string,Route>;fallback:ChannelCapabilities}>();

// Only trusted adapters register routes. Message metadata cannot grant a capability.
export function registerChannel(platform:string,routes:Record<string,Route>,maskUnknown=false) {
  if (!/^[a-z][a-z0-9_-]*$/.test(platform) || channels.has(platform))
    throw Error('Invalid or duplicate channel.');
  const kinds=new Map<string,Route>();
  for (const [kind,route] of Object.entries(routes)) {
    if (!kind || kind.includes(':') || !['group','private'].includes(route.scopeKind))
      throw Error('Invalid channel route.');
    kinds.set(kind,Object.freeze({...route}));
  }
  channels.set(platform,{routes:kinds,fallback:maskUnknown ? Object.freeze({...unknown,maskSender:true}) : unknown});
}

const common={voice:true,multipleStickers:true};
registerChannel('qq',{
  group:{...common,scopeKind:'group',repeat:true,maskSender:true,passiveWindowMs:300_000,mentions:'segments'},
  friend:{...common,scopeKind:'private',repeat:false,maskSender:true,passiveWindowMs:3_600_000,privateQuotes:true},
},true);
registerChannel('ob11',{
  group:{...common,scopeKind:'group',repeat:true,maskSender:false,mentions:'sender',resolveQuotes:true,forwards:true},
  private:{...common,scopeKind:'private',repeat:false,maskSender:false,resolveQuotes:true,forwards:true},
});

// The host's routed ID is authoritative, even for older records without metadata.
export function channelFor(id:string):ChannelCapabilities {
  const [platform,account,kind,peer,extra]=id.split(':',5);
  const channel=channels.get(platform!);
  if (!channel) return unknown;
  if (!account || !peer || extra!==undefined) return channel.fallback;
  return channel.routes.get(kind!) ?? channel.fallback;
}

export const isGroup=(id:string)=>channelFor(id).scopeKind==='group';
export interface ImageSource { id:string; url:string; size?:number }
export interface MessageReferences { current?:string; parent?:string }
export type SenderInfo = {
  forward?:import('./tool-services.js').ForwardSource;
  documents?:import('./documents.js').DocumentSource[];
  audio?:import('./audio.js').AudioSource[];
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
// Reference the one mutable, redacted body or asset at each position. A
// second copy of the text here would outlive masking, withdrawal and expiry.
const origin=z.enum(['author','quoted','forwarded','platform','placeholder']);
export type SegmentOrigin=z.infer<typeof origin>;
const incomingSegment = z.union([
  z.strictObject({
    type:z.enum(['text','parallel','forward','quote','card','nudge','unknown']), path:path.optional(),
    origin,
    card:z.instanceof(ParsedCard).optional(),
    activity:z.instanceof(GroupActivity).optional(),
    inline:z.array(z.union([
      z.strictObject({type:z.literal('text')}),
      z.strictObject({type:z.literal('mention'),target:z.enum(['all','member'])}),
      z.strictObject({type:z.literal('face'),id:z.int().nonnegative().optional()}),
    ])).max(128).optional(),
    // A mixed body has one redacted display string. Both segments reference
    // the same fixed, normalized card suffix, even if masking shortens the caption.
    previewLength:z.int().min(1).max(2048).optional(),
  }),
  z.strictObject({
    type:z.enum(['image','video','voice','file']), origin, assetId:z.string().min(1).max(520), path:path.optional(),
  }),
]);
export type IncomingSegment = z.infer<typeof incomingSegment>;

export const maxEmbeddedText = 131072;
// The live message is at depth zero. Only its ancestors count as quotes.
export const maxQuoteDepth = 8;
const embedded = z.strictObject({
  path, kind:z.enum(['message','parallel','forward','quote']), sender:z.string().max(96).optional(),
  text:z.string().max(maxEmbeddedText),
});
export type EmbeddedMessage = z.infer<typeof embedded>;
const asset = z.strictObject({
  id: z.string().min(1).max(520), kind: id,
  // Preserve the image position in an album even when there is no readable original.
  unavailable: z.literal(true).optional(),
  description: z.string().max(480).optional(), quoted: z.literal(true).optional(), path:path.optional(),
});
export type AssetRef = z.infer<typeof asset>;

export const messageSchema = z.strictObject({
  scopeKind:z.enum(['group','private']).optional(),
  groupId: id, id: messageId, userId: id, timestamp: z.int().nonnegative().default(Date.now),
  segments:z.array(incomingSegment).max(2*(1+128)+32).optional(),
  embedded:z.array(embedded).max(128).optional(), clipped:z.literal(true).optional(),
  senderName: z.string().min(1).max(96).optional(),
  unresolvedQuote:z.literal(true).optional(),
  // Normalization removed part of the original QQ message.
  noRepeat: z.literal(true).optional(),
  sticker: z.literal(true).optional(),
  text: z.string().default(''), replyToId: messageId.optional(),
  // The inbound trigger behind a quoted, confirmed bot reply. Host routing only.
  quoteSourceId: messageId.optional(),
  mentionTarget:z.literal(true).optional(),
  repliesToBot:z.literal(true).optional(),
  mentionedBot: z.boolean().default(false), explicit: z.boolean().default(false),
  isSelf: z.boolean().default(false), attachments: z.array(asset).max(32).default([]),
})
  .refine(m => !m.scopeKind || m.scopeKind === channelFor(m.groupId).scopeKind)
  .refine(m => m.text.trim() !== '' || m.attachments.length > 0);
export type Message = z.infer<typeof messageSchema>;
export type Segment =
  | import('./documents.js').DocumentSegment
  | { type: 'text'; text: string }
  | { type:'card'; format:'markdown'; content:string; text:string }
  | { type: 'mention'; target: 'sender'|'mentioned' }
  | { type: 'face'; id: number }
  | { type: 'asset'; asset: AssetRef }
  | { type: 'image'; data: Buffer; sticker?:{digest:string;description:string} }
  | { type: 'voice'; data: Buffer; transcript?: string };
export interface PreparedMedia {
  retryImage?:(data:Buffer,signal:AbortSignal)=>Promise<Buffer|undefined>;
}
export type Reply = {
  /** Local statistics, separate from chat history and model review. */
  localReport?:true;
  /** Set by the host after encoding. Omitted for raw transport calls. */
  preparedMedia?:PreparedMedia;
  groupId: string;
  repeat?: true;
  /** Acknowledges accepted work. Sequence 1 alone also covers final messages. */
  acknowledgement?: true;
  /** Host-only origin for delayed results. A proactive notification must
   * keep its archive recall link without emitting an expired QQ msg_id. */
  taskOrigin?:string;
  passiveDeadline?:number;
  sourceIds: string[];
  segments: Segment[];
} & ({proactive?:false;replyToId:string;sequence?:1|2;reference?:string} |
     {proactive:true;replyToId?:never;sequence?:never;reference?:never});
export interface Delivery { id:string; reference?:string; voiceFallback?:true; modelHidden?:true }
// The host runs commit exactly once after outbound review. Transports
// receive only the repeatable check, including after uploads/token refresh.
export interface OutputAdapter {
  readonly groupActivities?:boolean;
  supports?(groupId:string,kind:'card'|'image'):boolean;
  send(reply:Reply,signal:AbortSignal,check?:()=>void,commit?:()=>void):Promise<void|Delivery>;
}
