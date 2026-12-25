import { z } from 'zod';
import { chat, handled, type MainToolRegistry } from './host.js';

const ack = z.string().trim().min(1).max(240);
const researchArgs = z.strictObject({
  prompt:z.string().trim().min(1).max(180),
  url:z.string().min(1).max(2048).optional(),
  acknowledgement:ack.optional(),
});

export function registerResearch(tools:MainToolRegistry) {
  tools.register({
    title:'联网检索',
    name:'web_research',description:'委派子 Agent 检索公开资料、读网页并总结。只传公开问题和用户给出的链接。',
    schema:researchArgs, phases:['initial','scheduled','followUp'],
    isAvailable:turn=>!!turn.researchEnabled && !turn.web,
    validate:(args,turn)=>!turn.directResearchOnly || !!args.url,
    promptHint:'需要核实公开信息时调用 web_research。prompt 只写待核实的公开问题，不含网址、个人资料、账号、群名、聊天原文或凭据。'+
      '仅在本轮外层正文明确要求阅读公开链接时照抄 url。普通委派用 acknowledgement 简述要核实什么，不预告结果。定时执行和已回执时省略。',
    providerIds:({webAgent})=>webAgent?.providerIds() ?? [],
    execute:({acknowledgement,...task},ctx)=>{
      if (ctx.host?.phase==='followUp' || ctx.host?.phase==='scheduled') return handled(ctx.host.research(task));
      const host=chat(ctx.host);
      if (!host.eligible(task)) return {
        kind:'deliver',segments:[{type:'text',text:'这次没法安全地查到公开资料，可以换个公开链接或简短的问题吗？'}],
      };
      const receipt=acknowledgement ?? (task.url ? '我去读一下你发的网页，核对完回你。' : '我去查一下公开资料，核对完回你。');
      return handled(host.delegate('联网查询',receipt,task));
    },
  });
  tools.register({
    title:'低兴趣查询确认',
    name:'confirm_lookup',description:'确认门控为本次提问建议的查询并发送回执。',
    schema:z.strictObject({acknowledgement:ack}),isAvailable:turn=>!!turn.lookupOffer,
    promptHint:'lookupOffer 是待确认的查询。愿意时调用 confirm_lookup 并给一句自然的接单回执，否则直接回答或婉拒。',
    execute:({acknowledgement},ctx)=>{
      const host=chat(ctx.host);
      return handled(host.delegate(host.offer+'查询',acknowledgement));
    },
  });
}
