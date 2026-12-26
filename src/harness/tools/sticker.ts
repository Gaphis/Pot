import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { cleanStickerText, keywords } from '../stickers/matching.js';
import { mayStaySilent } from '../models/output.js';
import type { ToolOutcome } from '../tools.js';
import { chat, type MainToolRegistry } from './host.js';
import type { Segment } from '../contracts.js';

const mood=z.string().trim().min(1).max(16).refine(s=>cleanStickerText(s)===s && keywords(s).length>0);
const caption=z.string().max(60).transform(s=>s.replace(/[\r\n\u2028\u2029]+/gu,' ').trim())
  .refine(s=>s===cleanStickerText(s)).transform(s=>s.replaceAll('\u200d','').trim() ? s : undefined);

function companion(text:string) {
  if (!/^[\x60{\[]/u.test(text)) return text;
  try {
    return z.strictObject({text:z.string()}).parse(JSON.parse(text)).text;
  } catch { return; }
}

export function registerSticker(tools:MainToolRegistry) {
  tools.register({
    name:'reply_sticker',title:'表情包回复',
    description:'用一张表情包接梗。mood 填情绪或场景，如需配文，必须写入 text 参数，不另写正文。正经问题优先文字。stickerCooling 为 true 时只用文字。',
    schema:z.strictObject({mood,text:caption.optional()}),
    withText:(args,block)=>args.text ? args : {...args,text:companion(block)},
    isAvailable:turn=>!!turn.stickerEnabled,
    execute:async ({mood,text},ctx)=>{
      const host=chat(ctx.host);
      const choice=host.turn.context.stickerCooling ? undefined :
        await host.stickers?.pick(ctx.groupId,mood,ctx.signal);
      const fallback=():ToolOutcome=>{
        if (text) return {kind:'deliver',segments:[{type:'text',text}]};
        if (mayStaySilent(host.turn.context)) return {kind:'handled',outcome:'skipped'};
        return {kind:'feedback',data:{status:'no_sticker_available'}};
      };
      if (!choice || !choice.valid()) return fallback();
      const segments:Segment[]=text ? [{type:'text',text}] : [];
      segments.push({type:'image',data:choice.data,sticker:{digest:choice.digest,description:choice.description}});
      // During outbound review the sticker can be removed or enter cooldown.
      // Only fall back if our guard stopped delivery before the adapter ran.
      const expired=new BridgeError('QQ_DENIED','Sticker no longer available.');
      try {
        await host.send(segments,ctx.signal,undefined,undefined,()=>{
          if (!host.active()) throw new BridgeError('QQ_DENIED','Sticker tool access revoked.');
          if (!choice.valid()) throw expired;
        });
      } catch (error) {
        if (error===expired) return fallback();
        throw error;
      }
      choice.delivered();
      return {kind:'handled',outcome:'replied'};
    },
  });
}
