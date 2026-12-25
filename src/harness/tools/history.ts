import { BridgeError } from '../../shared/errors.js';
import { exactArgs, fuzzyArgs, type HistoryRequest } from '../history-search.js';
import type { ToolOutcome } from '../tools.js';
import { lookup, type LookupHost, type MainToolRegistry } from './host.js';

function search(host:LookupHost,request:HistoryRequest):ToolOutcome {
  const {archive,rankHistory}=host.ports;
  const {last,context}=host.turn;
  if (!archive) throw new BridgeError('HISTORY_UNAVAILABLE','No group archive.');
  const view=host.view();
  return {
    kind:'defer',name:'群记录查询',acknowledgement:'我翻一下群里的聊天记录。',
    run:async (abort,progress)=>{
      host.check(request.name,abort);
      progress('memory');
      return archive.withHistory(last,context.triggers[0]!.id,request,abort,async (result,current)=>{
        host.check(request.name,current);
        const items=request.name==='history_fuzzy'
          ? await rankHistory(request.args.query,result.items,request.args.limit ?? 6,current)
          : result.items;
        host.check(request.name,current);
        progress('writing');
        return host.answer(view,request.name,{...result,items},current);
      });
    },
  };
}

export function registerHistory(tools:MainToolRegistry) {
  tools.register({
    title:'群记录 · 时间和成员',
    name:'history_exact',description:'精确查找本群指定成员在给定北京时间段内的发言，按时间返回。',
    schema:exactArgs,phases:['initial','followUp'],
    isAvailable:turn=>!!turn.historyEnabled,
    promptHint:'查本群指定成员在明确时间的原话用 history_exact。根据 now 确定北京时间，from 和 to 写 YYYY-MM-DD HH:mm:ss，左闭右开。sender 用 me、bot 或本群消息的 userId，不猜身份。',
    execute:(args,ctx)=>search(lookup(ctx.host),{name:'history_exact',args}),
  });
  tools.register({
    title:'群记录 · 模糊检索',
    name:'history_fuzzy',description:'按语义查找本群过去的相关讨论，返回经 RAG 筛选的原文。',
    schema:fuzzyArgs,phases:['initial','followUp'],
    isAvailable:turn=>!!turn.historyEnabled && !!turn.fuzzyEnabled,
    promptHint:'只知道主题、线索或大意时用 history_fuzzy。query 写要核实的事，terms 写有区分度的词、同义词或简称。仅按当前问题检索，不查其他会话、不汇总个人隐私。',
    execute:(args,ctx)=>search(lookup(ctx.host),{name:'history_fuzzy',args}),
  });
}
