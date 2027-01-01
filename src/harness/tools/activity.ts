import { z } from 'zod';
import { actionSource,userText } from '../../shared/content.js';
import { isGroup } from '../../shared/channel.js';
import { InputError } from '../../shared/errors.js';
import type { ActivityAction } from '../activities.js';
import type { ActivityPort } from '../ports.js';
import type { Message } from '../contracts.js';
import { chat,type MainToolRegistry } from './host.js';
import { serviceTool } from './services.js';

const schema=z.strictObject({
  id:z.string().regex(/^[a-f0-9]{8}$/),action:z.enum(['read','join','leave']),
  choice:z.int().min(1).max(12).optional(),
});

// Only a complete, authored instruction can change a ballot. A quote,
// card, forwarded node or a model's interpretation cannot supply a vote.
export function activityInstruction(message:Message):ActivityAction|undefined {
  if (!isGroup(message.groupId) || !actionSource(message) || message.embedded?.length ||
      message.replyToId || message.unresolvedQuote || message.quoteSourceId || message.attachments.length ||
      message.mentionTarget || message.segments?.some(p=>p.type!=='text' || p.origin!=='author')) return;
  const body=userText(message).trim();
  const text=(message.mentionedBot ? body.replace(/^<@!?\w+>\s*/,'') : body).replace(/\s+/g,' ');
  const match=/^(投票|接龙|退出) #([a-f0-9]{8})(?: ([1-9]|1[0-2]))?$/.exec(text);
  if (!match || (match[1]==='投票')!==!!match[3]) return;
  return {id:match[2]!,action:match[1]==='退出'?'leave':'join',...(match[3] && {choice:Number(match[3])})};
}

export function activityContext(activities:ActivityPort,message:Message) {
  const id=/#([a-f0-9]{8})(?![a-f0-9])/i.exec(message.text)?.[1];
  if (id) {
    try {
      const item=activities.get(message.groupId,id.toLowerCase());
      return item?[item]:[];
    } catch {return [];}
  }
  return activities.list(message.groupId,false).slice(0,6);
}

export function registerActivity(tools:MainToolRegistry) {
  tools.register({
    ...serviceTool<z.infer<typeof schema>,'group_activity'>('group_activity',format=>(args,ctx)=>{
      const direct=ctx.host?.phase==='activity';
      const activities=ctx.host?.phase==='activity' ? ctx.host.activities : chat(ctx.host).activities;
      const message=ctx.triggers[0]!;
      const respond=(text:string)=>({kind:'deliver' as const,segments:[{type:'text' as const,text}]});
      if (!activities) return respond('群活动暂不可用。');
      if (args.action!=='read') {
        const request=activityInstruction(message);
        if (!direct || !request || request.id!==args.id || request.action!==args.action || request.choice!==args.choice)
          return respond('请本人直接发送完整的参与指令。');
      }
      try {
        const item=activities.act(message.groupId,message.userId,message.id,args);
        if (!item) return respond('这项活动已失效。');
        return respond(format(item.id,item.detail));
      } catch(error) {
        if (error instanceof InputError) return respond(error.message);
        throw error;
      }
    }),
    title:'群投票和接龙',schema,fields:['activities'],
    description:'查询管理台创建的群活动，从 activities 选择 id，action 填 read。参与由宿主逐条登记。投票发送“投票 #编号 选项序号”，接龙发送“接龙 #编号”，退出发送“退出 #编号”。',
    isAvailable:t=>!!t.activities?.length && t.triggers.length===1 && actionSource(t.triggers[0]),
    validate:(args,t)=>!!t.activities?.some(row=>row.id===args.id &&
      (args.action!=='join' ? !args.choice : row.detail.kind==='poll'
        ? !!args.choice && args.choice<=row.detail.options.length : !args.choice)),
  });
}
