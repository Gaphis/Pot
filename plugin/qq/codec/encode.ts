import { validDocument } from '../../../shared/documents.js';
import { BridgeError } from '../../../shared/errors.js';
import type { Reply } from '../../../shared/channel.js';
import { encodeInline, literalMarkdown, plainText } from './inline.js';

const invalid=()=>new BridgeError('QQ_MEDIA','Invalid reply segments.');

// Preserve the order of text, mentions and images. Adjacent text parts have
// no implicit separator. Only the host can supply an actual mention or image.
export function planContent(reply:Reply, member:(target:'sender'|'mentioned')=>string) {
  const parts=reply.segments;
  if (!parts.length || parts.length>128) throw invalid();
  const first=parts[0]!;
  if (first.type==='card') {
    if (parts.length!==1 || first.format!=='markdown' || !first.content.trim() ||
        Buffer.byteLength(first.content)>4096) throw invalid();
    return first;
  }
  if (first.type==='document') {
    if (parts.length!==1 || reply.proactive || !validDocument(first)) throw invalid();
    return first;
  }
  if (first.type==='voice') {
    if (parts.length!==1) throw invalid();
    return first;
  }

  const images:Buffer[]=[];
  const tokens:(string|{image:number}|{mention:string})[]=[];
  let text='',mentioned=false;
  function flush() {
    if (text) tokens.push(text);
    text='';
  }
  for (const part of parts) {
    if (part.type==='image') {
      flush();
      if (images.length>=32) throw invalid();
      tokens.push({image:images.length});
      images.push(part.data);
    } else {
      const value=encodeInline(part,member);
      if (typeof value==='string') text+=value;
      else {
        if (mentioned) throw invalid();
        flush();
        mentioned=true;
        tokens.push(value);
      }
    }
  }
  flush();
  const content=plainText(tokens.filter(t=>typeof t==='string').join(''));
  if (!content.trim() && !images.length && !mentioned) throw invalid();
  if (!mentioned && !images.length) return {type:'text' as const,content};
  if (!mentioned && images.length===1 && typeof tokens.at(-1)!=='string') {
    const image=parts.find(p=>p.type==='image')!;
    return {type:'image' as const,data:image.data,sticker:image.sticker,content};
  }
  return {
    type:'markdown' as const,images,
    render:(refs:string[])=>tokens.map(t=>{
      if (typeof t==='string') return literalMarkdown(t);
      if ('mention' in t) return '<qqbot-at-user id="'+t.mention+'" />';
      return refs[t.image];
    }).join(''),
  };
}
