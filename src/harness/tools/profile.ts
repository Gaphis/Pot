import { z } from 'zod';
import { invalidTool } from '../tools.js';
import { lookup, type MainToolRegistry } from './host.js';

export function registerProfile(tools:MainToolRegistry) {
  tools.register({
    name:'profile_lookup', title:'画像 · 本人偏好补查',
    description:'仅在资料不足时按关键词查发言者本人长期偏好。',
    schema:z.strictObject({topic:z.string().trim().min(1).max(24).refine(t=>!/[\p{Cc}\p{Cf}]/u.test(t))}),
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
