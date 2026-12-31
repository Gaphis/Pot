import type { Message } from '../contracts.js';
import { containsCredentials } from '../../shared/sensitive-text.js';

function field(raw:unknown,limit:number) {
  if (typeof raw!=='string' || containsCredentials(raw) ||
      /(?:\w+:)?\/\/|<@|<qqbot-|〔已隐藏〕|〔凭据已移除〕|〔附件地址已移除〕|\b[\da-f]{24,}\b|\d{8,}/iu.test(raw)) return;
  return raw.replace(/[\p{Cc}\p{Cf}\s]+/gu,' ').trim().slice(0,limit).replace(/[\uD800-\uDBFF]$/,'') || undefined;
}

// This is a turn-only, untrusted projection. Routing, permissions and link
// selection never consult titles, descriptions or nested template fields.
export function cardSummaries(triggers:readonly Message[],budget:number) {
  const result=[];
  for (const [source,message] of triggers.entries()) {
    if (message.isSelf || message.clipped) continue;
    for (const part of message.segments ?? []) {
      if (part.type!=='card' || part.origin!=='platform') continue;
      if (part.activity) {
        const row={source,path:part.path,activity:part.activity.snapshot};
        const size=JSON.stringify(row).length+1;
        if (size<=budget) {result.push(row);budget-=size;}
        if (result.length===4) return result;
        continue;
      }
      if (!part.card) continue;
      const {type,fields}=part.card;
      if (!type || !part.card.publicSummaryAllowed || !fields) continue;
      const title=field(fields.title,100),description=field(fields.desc,160),site=field(fields.source,48);
      if (!title && !description && !site) continue;
      const row={source,path:part.path,type,title,description,site};
      const length=JSON.stringify(row).length+1;
      if (length>budget) continue;
      result.push(row);
      budget-=length;
      if (result.length===4) return result;
    }
  }
  return result.length ? result : undefined;
}
