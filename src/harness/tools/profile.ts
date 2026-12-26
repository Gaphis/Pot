import { z } from 'zod';
import { isGroup } from '../../shared/channel.js';
import { validInlineText } from '../../shared/inline-text.js';
import { protectProfileReply, readFailure } from '../profile-read.js';
import { invalidTool } from '../tools.js';
import { lookup, type MainToolRegistry } from './host.js';

export function registerProfile(tools:MainToolRegistry) {
  tools.register({
    name:'profile_read',title:'画像 · 更新并重读指定成员',
    description:'本群任何人可请求查看或重读一名成员的画像，先更新再读。target 填 me（本人）、mentioned（有 profileTarget 的真实 @）或提问中明确写出的群名片、昵称、成员短 ID。只作交流参考，不公开画像。',
    schema:z.strictObject({target:z.string().min(1).max(96).refine(validInlineText).trim()}),
    phases:['initial','followUp'],
    isAvailable:turn=>!!turn.profileEnabled && !!turn.profileRead && isGroup(turn.triggers[0]?.groupId ?? ''),
    execute:({target},ctx)=>{
      const host=lookup(ctx.host);
      if (!host.ports.prepareProfileRead || host.turn.last.groupId!==ctx.groupId || host.turn.last.isSelf) invalidTool();
      const name='profile_read';
      host.check(name,ctx.signal);
      const read=host.ports.prepareProfileRead(target);
      const view=host.view();
      return {
        kind:'defer',name:'画像重读',acknowledgement:'我核对一下最近的发言，等我一下',
        run:async(signal,progress)=>{
          const allowed=()=>{host.check(name,signal);return ctx.allowed();};
          progress('memory');
          const result=await read(signal,allowed);
          host.check(name,signal);
          if (!('guidance' in result)) return [{type:'text',text:readFailure[result.status]}];
          const {isCurrent,...feedback}=result;
          if (!isCurrent()) return [{type:'text',text:readFailure.unavailable}];
          progress('writing');
          const segments=await host.answer(view,name,feedback,signal);
          // An editor or a withdrawal can invalidate the evidence while Main writes.
          if (!isCurrent()) return [{type:'text',text:readFailure.unavailable}];
          return segments.map(s=>s.type==='text' ? {...s,text:protectProfileReply(s.text,result)} : s);
        },
      };
    },
  });
  tools.register({
    name:'profile_lookup', title:'画像 · 本人偏好补查',
    description:'仅在资料不足时按关键词查发言者本人长期偏好。',
    schema:z.strictObject({topic:z.string().min(1).max(24).refine(validInlineText).trim()}),
    phases:['followUp'],
    isAvailable:turn=>!!turn.profileEnabled && !!turn.profileLookup,
    execute:({topic},ctx)=>{
      const host=lookup(ctx.host);
      if (!host.ports.lookupProfile || host.turn.last.groupId!==ctx.groupId || host.turn.last.isSelf) invalidTool();
      host.check('recall_memory',ctx.signal);
      const matches=host.ports.lookupProfile(topic);
      host.check('recall_memory',ctx.signal);
      return {kind:'feedback',data:matches ?? {status:'unavailable'}};
    },
  });
}
