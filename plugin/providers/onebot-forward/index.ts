import type { ServicePlugin } from '../../../harness/service-plugin.js';
import { maskMentions, redactCredentials } from '../../../shared/sensitive-text.js';

function object(value:unknown):Record<string,unknown> {
  return value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:{};
}

// The only request is for the server-issued handle on this turn. Never
// follow nested IDs, links, files, or CQ actions embedded in the response.
export default {
  id:'onebot-forward',
  capabilities:{forward_read:{default:true,async run(load,signal) {
    const raw=object(await load(signal));
    const lines:string[]=[];
    let partial=false,remaining=5900,nodes=128;
    const append=(text:string)=>{
      if (/\[CQ:|\/draw\s+auth|\/update\s+personality/i.test(text)) {partial=true;return;}
      const safe=maskMentions(redactCredentials(text)).replace(/https?:\/\/\S+|\d{7,}/giu,'〔已隐藏〕').trim();
      if (!safe) return;
      const line=Array.from(safe).slice(0,240).join('');
      if (line!==safe) partial=true;
      const size=Buffer.byteLength(JSON.stringify(line))+1;
      if (size>remaining || lines.length>=40) {partial=true;return;}
      lines.push(line);
      remaining-=size;
    };
    function read(items:unknown,depth:number) {
      if (!Array.isArray(items) || depth>4) {partial=true;return;}
      for (const item of items) {
        signal.throwIfAborted();
        if (--nodes<0 || lines.length>=40) {partial=true;break;}
        const node=object(item);
        const body=node.type==='node'?object(node.data):node;
        const content=body.content??body.message;
        if (typeof content==='string') {append(content);continue;}
        if (!Array.isArray(content)) {partial=true;continue;}
        let text='';
        for (const seg of content) {
          if (--nodes<0) {partial=true;break;}
          const {type,data}=object(seg);
          const value=object(data);
          if (type==='text' && typeof value.text==='string') text+=value.text;
          else if (type==='node' || type==='forward') {
            append(text); text='';
            read(type==='node'?[seg]:value.content??value.messages,depth+1);
          } else partial=true;
        }
        append(text);
      }
    }
    read(raw.messages??raw.message,0);
    return {lines,partial};
  }}},
} satisfies ServicePlugin;
