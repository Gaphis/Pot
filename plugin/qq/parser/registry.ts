import { GroupActivity,type ActivityDecoder } from '../../../shared/group-activity.js';
import { z } from 'zod';
import type { IncomingSegment } from '../../../shared/channel.js';
import type { ParsedCard } from '../../../shared/cards.js';
import { cardLink, legacyCard, parseCard } from './cards.js';
import type { Element } from './schema.js';

type BodyType = Exclude<IncomingSegment,{assetId:string}>['type'];
interface Body {
  type: BodyType;
  text: string;
  preview?: string;
  card?: ParsedCard;
  activity?:GroupActivity;
  // Only a message body can carry a textual transcript. Structured
  // metadata must not be reinterpreted as another user's commands.
  composite?: boolean;
}
type MessageParser = (item:Element, text:string) => Body;

const card:MessageParser = (item,text) => {
  const primary=parseCard(item.ark_data,'ark_data');
  const data=primary && Object.keys(primary.data).length ? primary :
    parseCard(item.ark,'ark') ?? legacyCard(text) ?? primary;
  const label=data?.publicSummaryAllowed
    ? '〔分享卡片〕' : '〔卡片不支持解析〕';
  return {type:'card',card:data,text:cardLink(data) ?? label};
};

const normal:MessageParser = (item,text) => {
  if (item.ark_data!=null || item.ark!=null) {
    const preview=card(item,text);
    // Never treat a serialized template or QQ's fallback summary as a request.
    if (!text || text.startsWith('[卡片消息]') || legacyCard(text,true))
      return {...preview,composite:true};
    return {type:'text',text,preview:preview.text,card:preview.card,composite:true};
  }
  const data=!item.attachments?.length && !item.msg_elements?.length && legacyCard(text);
  return data ? {type:'card',card:data,text:cardLink(data) ?? '〔卡片不支持解析〕'} :
    {type:'text',text,composite:true};
};

const parallel:MessageParser = (_,text) => ({type:'parallel',text,composite:true});
const forward:MessageParser = (_,text) => ({type:'forward',text,composite:true});
const quote:MessageParser = (_,text) => ({type:'quote',text,composite:true});

const participant=z.object({is_you:z.boolean().optional()}).optional();
const nudgeData=z.object({from:participant,to:participant});
const nudge:MessageParser = (item) => {
  const data=nudgeData.safeParse(item.nudge).data;
  const text=data?.to?.is_you ? '有人戳了戳你' : data?.from?.is_you ? '你戳了戳对方' : '戳一戳';
  return {type:'nudge',text:'〔'+text+'〕'};
};

const unknown:MessageParser = () => ({type:'unknown',text:'〔未知消息不支持解析〕'});
const registry = new Map<number, MessageParser>([
  [0,normal], [3,card], [101,parallel], [102,forward], [103,quote], [104,nudge],
]);

// Native bridge extensions may opt in to decoding a known card payload.
export function parseBody(item:Element,activity?:ActivityDecoder) {
  const parse=registry.get(item.message_type ?? 0) ?? unknown;
  const body=parse(item,item.content?.trim() ?? '');
  if (!activity || !body.card || body.card.clipped || !body.card.type) return body;
  const decoded=activity(body.card.type,body.card.fields);
  if (!decoded) return body;
  return {...body,activity:new GroupActivity(decoded)};
}
