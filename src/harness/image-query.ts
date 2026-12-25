import { z } from 'zod';
import { maxImageBatch } from '../shared/model-contract.js';
import type { AssetRef, Message } from './contracts.js';
import { shortId } from './gate-history.js';

// The model chooses one of this turn's numbered sources. It never specifies a
// file, message ID, cache key or another conversation.
const numbers = z.array(z.int().min(1).max(32)).min(1).max(maxImageBatch)
  .refine(values => new Set(values).size === values.length);
export const imageHint = z.union([
  z.literal('clarify'), z.literal('invalid'),
  z.strictObject({
    source:z.int().positive(),
    images:z.union([z.literal('all'),numbers]),
    position:z.enum(['left','right','center','all']).default('all'),
    intent:z.enum(['character','person','text','detail']).default('detail'),
  }),
]).nullish().catch(() => 'invalid' as const);
export type ImageHint = z.infer<typeof imageHint>;
export type Finding = { status:'observed'|'candidate'|'unknown'|'ambiguous'|'missing'|'unavailable';
  basis:string; label?:string; position?:string; path?:string; index?:number };
export type Detail = Finding | {
  status:'album'; items:(Finding & {index:number})[]; basis:string; path?:string;
};
export const isImage = (a:AssetRef)=>a.kind==='image'||a.kind.startsWith('image/');

export interface ImageOption {
  source:number;
  from:'current'|'quote'|'recent';
  messageId:string;
  count:number;
}
interface Source {
  option:ImageOption;
  message:Message;
  trigger?:Message;
  assets:AssetRef[];
}

export function imageSources(triggers:Message[], recent:Message[], parentOf:(m:Message)=>Message|undefined) {
  const sources:Source[]=[];
  const group=triggers[0]!.groupId;
  function add(message:Message, assets:AssetRef[], from:ImageOption['from'], trigger?:Message) {
    if (message.groupId !== group || !assets.length) return;
    const option = {source:sources.length+1,from,messageId:shortId(message.id,group),count:assets.length};
    sources.push({option,message,trigger,assets});
  }
  for (const trigger of triggers) {
    const images=trigger.attachments.filter(isImage);
    const quoted=images.filter(a=>a.quoted);
    const parent=quoted.length ? undefined : parentOf(trigger);
    if (parent) add(parent,parent.attachments.filter(isImage),'quote',trigger);
    else add(trigger,quoted,'quote',trigger);
    add(trigger,images.filter(a=>!a.quoted),'current',trigger);
  }
  // An unresolved reference cannot silently turn into some other recent photo.
  if (!sources.length && !triggers.some(m=>m.unresolvedQuote || m.replyToId)) {
    for (const m of recent.toReversed()) add(m,m.attachments.filter(isImage),'recent');
  }
  return sources;
}

export interface DetailQuery {
  question:string;
  position:'left'|'right'|'center'|'all';
  intent:'character'|'person'|'text'|'detail';
}
export type ImagePlan =
  | { action:'skip'|'clarify'|'invalid'|'missing'|'limit' }
  | { action:'inspect'; message:Message; from:ImageOption['from']; query:DetailQuery;
      selected:{asset:AssetRef;index:number}[] };

export function planImages(sources:Source[], decision:ImageHint, admitted:Message[]):ImagePlan {
  if (decision == null) return {action:'skip'};
  if (typeof decision === 'string') return {action:decision};
  const source=sources[decision.source-1];
  if (!source) return {action:sources.length ? 'invalid' : 'missing'};
  const last=admitted.at(-1)!;
  if (source.message.groupId !== last.groupId || (source.trigger && !admitted.includes(source.trigger))) {
    return {action:'invalid'};
  }
  const {images,position,intent}=decision;
  if (images!=='all' && images.some(i=>i>source.assets.length)) return {action:'invalid'};
  const selected=source.assets.map((asset,i)=>({asset,index:i+1}))
    .filter(({index})=>images==='all'||images.includes(index));
  if (selected.length>maxImageBatch) return {action:'limit'};
  const question=admitted.filter(m=>m.userId===last.userId).map(m=>m.text.replace(/<@[^>]*>/g,'').trim())
    .filter(Boolean).join(' ').slice(0,350);
  return {action:'inspect',message:source.message,from:source.option.from,selected,
    query:{question,position,intent}};
}
