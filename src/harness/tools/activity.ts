import { z } from 'zod';
import { actionSource,userText } from '../../shared/content.js';
import { chat,type MainToolRegistry } from './host.js';
import { serviceTool } from './services.js';

const schema=z.strictObject({
  id:z.string().regex(/^[a-f0-9]{8}$/),action:z.enum(['read','join','leave']),
  choice:z.int().min(1).max(12).optional(),
});

export function registerActivity(tools:MainToolRegistry) {
  tools.register({
    ...serviceTool<z.infer<typeof schema>,'group_activity'>('group_activity',format=>(args,ctx)=>{
      const host=chat(ctx.host);
      const {last}=host.turn;
      const respond=(text:string)=>({kind:'deliver' as const,segments:[{type:'text' as const,text}]});
      const item=host.activities?.list(last.groupId).find(row=>row.id===args.id);
      if (!item) return respond('这项活动已失效。');
      if (args.action==='read' || item.detail.closed) return respond(format(item.id,item.detail));
      const request=userText(last).trim().replace(/^<@!?\w+>\s*/,'');
      if (last.embedded?.length || last.replyToId || last.unresolvedQuote || last.attachments.length ||
          last.segments?.some(p=>p.type!=='text' || p.origin!=='author'))
        return respond('请直接发送参与指令。');
      const label=item.detail.kind==='poll'?'投票':'接龙';
      const target='#'+args.id;
      const instruction=args.action==='leave'?'退出 '+target :
        label+' '+target+(item.detail.kind==='poll'?' '+args.choice:'');
      if (request.replace(/\s+/g,' ')!==instruction)
        return respond('请本人直接发送「'+instruction+'」确认。');
      host.check('group_activity',ctx.signal);
      const updated=host.activities!.act(last.groupId,last.userId,last.id,args);
      return respond(updated?format(updated.id,updated.detail):'这项活动已失效。');
    }),
    title:'群投票和接龙',schema,fields:['activities'],
    description:'查询管理台已创建的群活动。从 activities 选择 id。read 查询，join 参与，leave 退出。投票须本人发送“投票 #编号 选项序号”，接龙发送“接龙 #编号”，退出发送“退出 #编号”。',
    isAvailable:t=>!!t.activities?.length && t.triggers.length===1 && actionSource(t.triggers[0]),
    validate:(args,t)=>!!t.activities?.some(row=>row.id===args.id &&
      (args.action!=='join' ? !args.choice : row.detail.kind==='poll'
        ? !!args.choice && args.choice<=row.detail.options.length : !args.choice)),
  });
}
