import { isGroup } from '../../shared/channel.js';
import { boundedText } from '../gate-summary.js';
import { shortId } from '../gate-history.js';
import type { Message } from '../contracts.js';
import type { Conversations } from './conversations.js';

export interface AmbientRow { id:string; userId:string; text?:string; image?:string; replyToId?:string }

const safe=(s:string)=>!/(?:https?:|data:|rkey=|token=|\/draw\s+auth\b|\/update\s+personality\b|〔凭据已移除〕)/iu.test(s);

// Read the arrival ring through the *focused* trigger, never the current
// tail of a busy room. Copy only bounded data; don't mutate either timeline.
export function recentAmbient(history:Pick<Conversations,'messages'|'main'>, triggers:Message[],
    mode:'none'|'recent'|'extended',limit:number,repeated:(message:Message)=>boolean) {
  const last=triggers.at(-1)!;
  const group=last.groupId;
  if (!isGroup(group) || !limit || mode==='none') return;
  const count=Math.min(limit,mode==='extended'?8:6);
  const ids=new Set(triggers.map(m=>m.id));
  const main=history.main.get(group);
  const rows:AmbientRow[]=[];
  const sources=history.messages.recent(group,last.id,count+ids.size);
  const id=(s:string)=>shortId(s,group);
  for (const m of sources.reverse()) {
    if (ids.has(m.id)) continue;
    if (m.isSelf || main?.contains(m) || rows.length>=count) break;
    if (m.groupId!==group || m.clipped || m.noRepeat || m.embedded?.length || repeated(m) ||
        m.timestamp>last.timestamp || last.timestamp-m.timestamp>120000) continue;
    const text=m.text.trim();
    const image=m.attachments.find(a=>!a.quoted && !a.path && a.kind.startsWith('image') && a.description)?.description;
    const item:AmbientRow={id:id(m.id),userId:id(m.userId),replyToId:m.replyToId ? id(m.replyToId) : undefined};
    if (text && safe(text)) item.text=boundedText(text,320);
    if (image && safe(image)) item.image=boundedText(image,160);
    if (!item.text && !item.image) continue;
    if (Buffer.byteLength(JSON.stringify([item,...rows]))>2048) break;
    rows.unshift(item);
  }
  return rows.length ? rows : undefined;
}
