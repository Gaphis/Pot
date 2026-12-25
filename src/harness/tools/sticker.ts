import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { mayStaySilent } from '../models/output.js';
import { chat, type MainToolRegistry } from './host.js';
import type { Segment } from '../contracts.js';

const line=(max:number)=>z.string().trim().min(1).max(max).refine(s=>!/[\p{Cc}\p{Cf}]/u.test(s));

export function registerSticker(tools:MainToolRegistry) {
  tools.register({
    name:'reply_sticker',title:'表情包回复',
    description:'用一张表情包接梗。mood 填情绪或场景，text 可选短配文。正经问题优先文字。stickerCooling 为 true 时只用文字。',
    schema:z.strictObject({mood:line(16),text:line(60).optional()}),
    isAvailable:turn=>!!turn.stickerEnabled,
    execute:async ({mood,text},ctx)=>{
      const host=chat(ctx.host);
      const choice=host.turn.context.stickerCooling ? undefined :
        await host.stickers?.pick(ctx.groupId,mood,ctx.signal);
      const segments:Segment[]=text ? [{type:'text',text}] : [];
      if (!choice) {
        if (!text && mayStaySilent(host.turn.context)) return {kind:'handled',outcome:'skipped'};
        return {kind:'deliver',segments:text ? segments : [{type:'text',text:'没翻到合适的表情包呀'}]};
      }
      segments.push({type:'image',data:choice.data,sticker:{digest:choice.digest,description:choice.description}});
      await host.send(segments,ctx.signal,undefined,undefined,()=>{
        if (!host.active() || !choice.valid()) throw new BridgeError('QQ_DENIED','Sticker no longer available.');
      });
      choice.delivered();
      return {kind:'handled',outcome:'replied'};
    },
  });
}
