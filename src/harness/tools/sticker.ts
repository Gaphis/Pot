import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { cleanInlineText, validInlineText } from '../../shared/inline-text.js';
import { keywords } from '../stickers/matching.js';
import { mayStaySilent } from '../models/output.js';
import { invalidTool, type ToolOutcome } from '../tools.js';
import type { MainToolRegistry } from './host.js';
import type { Segment } from '../contracts.js';

const mood=z.string().trim().min(1).max(16).refine(s=>validInlineText(s) && keywords(s).length>0);
const caption=z.string().max(60).transform(s=>s.replace(/[\r\n\u2028\u2029]+/gu,' ').trim())
  .refine(s=>s===cleanInlineText(s)).transform(s=>s.replaceAll('\u200d','').trim() ? s : undefined);

function companion(text:string) {
  if (!/^[\x60{\[]/u.test(text)) return text;
  try {
    return z.strictObject({text:z.string()}).parse(JSON.parse(text)).text;
  } catch { return; }
}

export function registerSticker(tools:MainToolRegistry) {
  tools.register({
    name:'reply_sticker',title:'表情包回复',
    description:'用表情包接梗、吐槽或表达情绪，不必等人要图。mood 优先选本轮 stickerMoods 中贴切的情绪，也可填具体场景。可以只发图，配文放 text，不另写正文。认真提问或已接单时先答清楚。',
    phases:['initial','followUp'],
    schema:z.strictObject({mood,text:caption.optional()}),
    withText:(args,block)=>args.text ? args : {...args,text:companion(block)},
    isAvailable:turn=>!!turn.stickerEnabled,
    execute:async ({mood,text},ctx)=>{
      const host=ctx.host;
      if (host?.phase!=='initial' && host?.phase!=='followUp') invalidTool();
      const choice=await host.stickers?.pick(ctx.groupId,mood,ctx.signal);
      const fallback=():ToolOutcome=>{
        if (text) return {kind:'deliver',segments:[{type:'text',text}]};
        if (host.phase==='initial' && mayStaySilent(host.turn.context)) return {kind:'handled',outcome:'skipped'};
        return {kind:'feedback',data:{status:'no_sticker_available'}};
      };
      if (!choice || !choice.valid()) return fallback();
      host.stickers?.record?.('matched');
      const segments:Segment[]=text ? [{type:'text',text}] : [];
      segments.push({type:'image',data:choice.data,sticker:{digest:choice.digest,description:choice.description}});
      // During outbound review the sticker can be removed or disabled.
      // Only fall back if our guard stopped delivery before the adapter ran.
      const expired=new BridgeError('QQ_DENIED','Sticker no longer available.');
      const check=()=>{
        ctx.signal.throwIfAborted();
        if (!ctx.allowed()) throw new BridgeError('QQ_DENIED','Reply permission revoked.');
      };
      const beforeDelivery=()=>{
        check();
        if (!host.active()) {
          if (host.phase==='followUp') throw expired;
          throw new BridgeError('QQ_DENIED','Sticker tool access revoked.');
        }
        if (!choice.valid()) throw expired;
      };
      const delivered=()=>{
        choice.delivered();
        host.stickers?.record?.('delivered');
      };
      // An acknowledged lookup already owns the second send. Never send from
      // inside its run() or a transport error could trigger an extra reply.
      if (host.phase==='followUp') return {
        kind:'deliver',segments,beforeDelivery,delivered,
        fallback:{
          reason:expired,check,
          prepare:async (signal,progress)=>{
            if (text) return [{type:'text',text}];
            progress('writing');
            // Acknowledged work still owes an answer. A disabled sticker
            // tool contributes neither feedback nor a second tool grant.
            return host.active() ? host.answer(host.view(),'reply_sticker',{status:'no_sticker_available'},signal)
              : host.textOnly(signal);
          },
        },
      };
      try {
        await host.send(segments,ctx.signal,undefined,undefined,beforeDelivery);
      } catch (error) {
        if (error===expired) return fallback();
        throw error;
      }
      delivered();
      return {kind:'handled',outcome:'replied'};
    },
  });
}
