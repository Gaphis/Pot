import { z } from 'zod';
import { userText,actionSource } from '../../shared/content.js';
import { containsCredentials,redactCredentials } from '../../shared/sensitive-text.js';
import { webQuery } from '../../shared/web-contract.js';
import { invalidTool } from '../tools.js';
import type { TurnData } from '../turn-data.js';
import type { MainToolRegistry } from './host.js';
import { serviceTool } from './services.js';

const lookupAction=/(?:联网|上网|网上|在线|外部|用\s*(?:MCP|Web|Google)|通过\s*(?:MCP|Web))\s*(?:帮我|帮忙|去|再|进行|做)?\s*(?:查|搜|检索|核实|验证|查证|核对)|查(?:查|一下)?(?:官方|公开|网络|文档)|核实(?:来源|真伪)|(?:帮我|麻烦|请|去|再|然后|接着|并|顺便)\s*(?:搜索|搜一下|联网查|上网查|外查)|^(?:搜索|搜一下|检索|查一下|查查|search\b|google\b)/iu;
const aboutLookup=/(?:解释|介绍|说明|是什么|什么意思|怎么用|如何使用|为什么|能否|能不能|是否|会不会).{0,20}(?:联网|搜索|检索|MCP|Web|查证)|(?:搜索|联网|检索|MCP|Web).{0,16}(?:是什么|什么意思|怎么用|工作原理|如何使用)/iu;

export function requestedSearch(turn:TurnData) {
  const {triggers}=turn;
  if (!triggers.every(m=>m.userId===triggers[0]?.userId && !m.isSelf && !m.clipped) ||
      !triggers.some(actionSource)) return false;
  const request=triggers.map(userText).join(' ');
  // A product name or a question about an operation is not an instruction
  // to send data to it. Require a directed lookup in the live author text.
  if (/(?:别|不要|不用|无需|禁止|不许|不准|不能|不想|不需要|勿|不)(?:再|去|用|要|进行)?(?:联网|上网|网上|在线|查|搜|外发|上传|使用)|仅本地|只看本地|offline|no search/iu.test(request)) return false;
  const parts=request.split(/[，。！？；,;!?\n]/u);
  return parts.some(part=>{
    const clause=part.trim().replace(/^<@!?\w+>\s*/,'');
    return lookupAction.test(clause) && !aboutLookup.test(clause);
  });
}

export function registerVerify(tools:MainToolRegistry) {
  const schema=z.strictObject({keywords:z.string().trim().min(1).max(120),
    task:z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/).optional()});
  tools.register({
    ...serviceTool<z.infer<typeof schema>,'verify_public'>('verify_public',extract=>async(args,ctx)=>{
      const host=ctx.host;
      if (host?.phase!=='verification') invalidTool();
      const turn=host.turn.context;
      const evidence=JSON.stringify(turn.toolFeedback?.data??turn.detail??'');
      const input=redactCredentials(evidence+' '+turn.triggers.map(userText).join(' '))
        .replace(/https?:\/\/[^\s"<>]+|[\w.+-]+@[\w.-]+|(?:password|密码|账号|用户名|手机号|token|secret)\s*[:=：]\s*[^\s",，]+/giu,' ');
      const query=extract(args.keywords,input);
      if (!webQuery.safeParse(query).success || containsCredentials(query))
        return {kind:'feedback',data:{status:'blocked',reason:'未找到可安全外查的公开关键词'}};
      return {kind:'feedback',data:await host.verify(query,args.task,ctx.signal)};
    }),
    title:'脱敏查证',schema,phases:['verification'],fields:['taskTypes'],
    description:'只在本人明确要求外查时使用。keywords 填资料中的公开软件名、错误码或公共主题词，以空格分隔，不能附原文、账号或链接。默认联网搜索，指定已授权的公开查询任务时填 task。',
    isAvailable:t=>!!t.externalCheck && requestedSearch(t) && (!!t.researchEnabled || !!t.taskTypes?.length),
    validate:({task},t)=>task ? !!t.taskTypes?.some(item=>item.id===task) : !!t.researchEnabled && !t.directResearchOnly,
  });
}
