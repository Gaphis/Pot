import type { Message, SenderInfo } from '../../../shared/channel.js';
import { references } from '../references.js';
import { parseContent } from './content.js';
import { element, incoming } from './schema.js';

// Synchronous protocol boundary. Return private source handles separately
// so neither message persistence nor prompt projection sees transport data.
export function translate(appId:string, event:string, payload:unknown,activity?:import('../../../shared/group-activity.js').ActivityDecoder) {
  const direct=event==='C2C_MESSAGE_CREATE';
  if (!direct && event!=='GROUP_AT_MESSAGE_CREATE' && event!=='GROUP_MESSAGE_CREATE') return;
  const m=incoming.safeParse(payload).data;
  if (!m || m.author.bot) return;
  const userId=direct ? m.author.user_openid : m.author.member_openid;
  const target=direct ? userId : m.group_openid;
  const timestamp=Date.parse(m.timestamp);
  if (!target || !userId || !Number.isFinite(timestamp)) return;
  const peer={kind:direct ? 'friend' as const : 'group' as const,id:target};
  const mentionedBot=event==='GROUP_AT_MESSAGE_CREATE' || !!m.mentions?.some(x=>x.is_you);
  const {text,type,segments,embedded,media,clipped}=parseContent(m.id,m,userId,direct?undefined:activity);
  const {images,documents,audio,assets:attachments}=media;
  if (!text && !mentionedBot && !attachments.length) return;

  const message:Message={
    id:m.id,groupId:['qq',appId,peer.kind,peer.id].join(':'),userId,timestamp,
    scopeKind:direct ? 'private' : 'group',explicit:direct,mentionedBot,isSelf:false,
    text:text || (mentionedBot && !attachments.length ? '@' : ''),segments,attachments,
    ...(embedded.length && {embedded}),...(clipped && {clipped:true as const}),
  };
  const parent=type==='quote' ? element.safeParse(m.msg_elements?.[0]).data?.msg_idx : undefined;
  const refs=references(m.message_scene?.ext ?? [],parent);
  if (type==='quote' && !refs?.parent) message.unresolvedQuote=true;

  const hasCard=segments.some(s=>s.type==='card');
  const sticker=!hasCard && type==='text' && images.length===1 && /^<faceType\s*=[^<>]+>$/i.test(m.content.trim()) &&
    (text==='〔表情包〕' || /^〔表情：[^〕]+〕$/u.test(text));
  if (sticker && !refs?.parent) message.sticker=true;
  if (hasCard || type!=='text' || refs?.parent || m.mentions?.length || m.msg_elements?.length ||
      (m.attachments?.length ?? 0)!==images.length || (!sticker && text!==m.content.trim())) message.noRepeat=true;

  const others=(m.mentions ?? []).filter(p=>!p.is_you);
  const targets=[...new Set(others.flatMap(p=>p.member_openid && !p.bot && p.scope!=='all' ? [p.member_openid] : []))];
  const replyIndex=m.message_scene?.ext?.map(x=>/^(?:msg_idx=|msgIdx:)([a-zA-Z0-9+/=_-]{1,512})$/.exec(x)?.[1]).find(Boolean);
  const sender:SenderInfo={
    ...(documents.length && {documents}),
    ...(replyIndex && {replyIndex}),
    ...(refs && {refs}),
    ...(targets.length && !direct ? {targets} : {}),
    ...(others.some(p=>!p.member_openid || p.bot || p.scope==='all') ? {ambiguousTarget:true} : {}),
    username:m.author.username,card:direct ? undefined : m.author.member_nickname,
    role:direct ? undefined : m.author.member_role,avatar:m.author.avatar,
  };
  // Transport handles must not survive JSON logging, storage or object spreads.
  if (audio.length && !clipped) Object.defineProperty(sender,'audio',{value:audio});
  if (!direct && sender.targets?.length===1 && !sender.ambiguousTarget) message.mentionTarget=true;
  return {peer,message,images,sender};
}
