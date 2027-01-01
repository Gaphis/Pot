import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { channelFor } from '../../shared/channel.js';
import { actionSource } from '../../shared/content.js';
import { chat, type MainToolRegistry } from './host.js';

export function registerMention(tools:MainToolRegistry) {
  tools.register({
    name:'reply_mention',fields:['mentionOptions'],title:'群内 @ 回复',
    description:'需要在群里明确提醒一位成员时发送一条带真实 @ 的文字。source 选本轮 mentionOptions 中的零基下标。sender 是该条发言者，mentioned 是该条明确 @ 的唯一其他成员。只对当前对话中明确的对象使用，不代传私事，不群发。普通接话直接回复即可，正文不要手写 @ 标签或账号。',
    schema:z.strictObject({
      source:z.int().min(0).max(63),target:z.enum(['sender','mentioned']),
      text:z.string().trim().min(1).max(1000),
    }),
    isAvailable:t=>!!t.mentionOptions?.length,
    validate:({source,target},turn)=>turn.mentionOptions?.some(item=>
      item.source===source && (target==='sender' || item.mentioned)) ?? false,
    execute:async ({source,target,text},ctx)=>{
      const host=chat(ctx.host);
      const m=host.turn.context.triggers[source];
      if (!m) throw new BridgeError('QQ_DENIED','Missing current group message.');
      const check=()=>{
        ctx.signal.throwIfAborted();
        const channel=channelFor(m.groupId);
        if (!host.active() || !actionSource(m) || m.groupId!==ctx.groupId || m.id!==host.sourceIds[source] ||
            channel.scopeKind!=='group' || !channel.mentions || (target==='mentioned' && !m.mentionTarget))
          throw new BridgeError('QQ_DENIED','Missing current group mention target.');
      };
      check();
      await host.send([{type:'mention',target},{type:'text',text:' '+text}],ctx.signal,undefined,m.id,check);
      return {kind:'handled',outcome:'replied'};
    },
  });
}
