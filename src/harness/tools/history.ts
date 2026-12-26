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
    kind:'defer',name:'群记录查询',acknowledgement:'我翻一下群里的聊天记录。',acceptUpdates:true,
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
    name:'history_exact',description:'本群原话，北京时间[from,to)，当天 HH:mm。默认本人，bot/quoted(被引者)/userId。',
    schema:exactArgs,phases:['initial','followUp'],
    isAvailable:turn=>!!turn.historyEnabled,
    execute:(args,ctx)=>search(lookup(ctx.host),{name:'history_exact',args}),
  });
  tools.register({
    title:'群记录 · 模糊检索',
    name:'history_fuzzy',description:'按话题检索本群原文。query 写问题，terms 可填关键词、简称或同义词。勿汇总个人隐私。',
    schema:fuzzyArgs,phases:['initial','followUp'],
    isAvailable:turn=>!!turn.historyEnabled && !!turn.fuzzyEnabled,
    execute:(args,ctx)=>search(lookup(ctx.host),{name:'history_fuzzy',args}),
  });
}
