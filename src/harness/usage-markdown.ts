import { beijing } from './timing.js';
import type { UsageFilters,UsageGroup,UsageRow,UsageTotals } from './usage-report.js';

const dimensions={scope:'会话窗口',user:'触发用户',role:'模型角色',trigger:'触发类型',model:'模型',day:'日期'};
const results={all:'全部',failed:'失败',success:'成功',empty:'空响应',retry:'重试'};
const triggers={direct:'直接触发',batch:'群聊批次',command:'命令',memory:'记忆',scheduled:'定时',system:'系统'};
const roles={main:'主回复',interest:'门控',memory:'记忆',rag:'检索',vision:'原图识别',detail:'原图补查',
  compact:'门控压缩',mainCompact:'主回复压缩',draw:'绘图',web:'联网',task:'后台任务',personality:'人格更新',
  outbound:'出站检查',stt:'语音转写'};
const phases={gate:'门控',initial:'首轮',followUp:'跟进',scheduled:'定时',schedule:'定时管理',feedback:'工具反馈'};
const tasks={chat:'聊天',accepted:'绘图接单',finished:'成图配文',full:'队满说明'};

function cell(value:string|number) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu,' ')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('|','&#124;').replace(/[\\`*_\[\]~]/gu,'\\$&');
}

function tableRow(...values:(string|number)[]) {
  return '| '+values.map(cell).join(' | ')+' |';
}

function alias(prefix:string) {
  const names=new Map<string,string>();
  return (value:string)=>{
    if (!names.has(value)) names.set(value,prefix+(names.size+1));
    return names.get(value)!;
  };
}

function summaryRow(label:string,stats:UsageTotals) {
  const hit=stats.cachedInput ? (100*stats.cacheRead/stats.cachedInput).toFixed(2)+'%' : '—';
  return tableRow(label,stats.calls,stats.failed,stats.empty,stats.retries,stats.input,stats.cacheRead,
    stats.cacheWrite,stats.output,stats.totalTokens,hit,stats.calls?Math.round(stats.durationMs/stats.calls):0);
}

export function usageMarkdown(mode:'anonymous'|'identified',filter:UsageFilters,summary:UsageTotals,
    groups:(UsageGroup & UsageTotals)[],items:UsageRow[],identities:Map<number,{groupId:string;users:string[]}>,warning='') {
  const anonymous=mode==='anonymous';
  const windowAlias=alias('窗口'),userAlias=alias('用户'),turnAlias=alias('轮次'),modelAlias=alias('模型');
  const windows=new Map<string,string>(),members=new Map<string,string>();
  const model=(row:UsageRow)=>[row.bridge,row.provider,row.model].filter(Boolean).join(' / ');
  for (const row of items) {
    const identity=identities.get(row.id);
    if (!identity || !row.origin) continue;
    windows.set(row.origin.scope,identity.groupId);
    identity.users.forEach((user,i)=>members.set(row.origin!.scope+'/'+row.origin!.users[i],user));
  }
  const rows=items.map(row=>{
    const origin=row.origin;
    const scope=origin?.scope;
    const room=scope ? anonymous?windowAlias(scope):windows.get(scope)??scope : '系统';
    if (scope) windows.set(scope,room);
    const users=origin?.users.map(id=>{
      const key=scope+'/'+id;
      const user=anonymous?userAlias(key):members.get(key)??id;
      members.set(key,user);
      return user;
    });
    const {input,output,cacheRead=0,cacheWrite=0,totalTokens,reasoningTokens}=row.usage;
    const allInput=input+cacheRead+cacheWrite;
    const status=row.failed ? row.failureCode??'失败' : '成功';
    return tableRow(anonymous?beijing(row.time).slice(0,10):beijing(row.time),
      row.turnId ? anonymous?turnAlias(row.turnId):row.turnId : '—',room,users?.join('、')||'—',
      triggers[origin?.trigger??'system'],roles[row.role],row.task?tasks[row.task]:row.phase?phases[row.phase]:'—',
      anonymous?modelAlias(model(row)):model(row),row.attempt,status,row.transport?.kind??'—',
      row.durationMs,allInput,cacheRead,cacheWrite,output,reasoningTokens??'—',totalTokens??allInput+output);
  });
  const label=(group:UsageGroup)=>{
    if (group.key==='system') return '系统或未记录';
    if (filter.by==='user') return windows.get(group.scope!)+' / '+members.get(group.key);
    if (filter.by==='scope') return windows.get(group.key)??'—';
    if (filter.by==='model' && anonymous) return modelAlias(group.key);
    if (filter.by==='trigger') return triggers[group.key as keyof typeof triggers];
    if (filter.by==='role') return roles[group.key as keyof typeof roles];
    return group.label;
  };
  const lines=[
    '# Pot 请求用量 · '+(anonymous?'匿名':'非匿名'),'',
    '北京时间 '+(filter.from??'起始')+' 至 '+(filter.to??'最新')+' · '+results[filter.result]+' · 按'+dimensions[filter.by]+'统计','',
    ...(warning?[warning,'']:[]),
    anonymous?'会话、用户、轮次和模型代号仅在本文件内有效。时间保留到日期。':
      '历史记录或后台调用缺少原始标识时，使用会话摘要和成员短 ID。','',
    '仅统计返回用量的尝试。输入包含缓存读写，推理计入输出。命中率按已报告缓存拆分的输入计算。','',
    ...(filter.by==='user'?['多人参与的请求分别计入各成员，总计只计一次。','']:[]),
    '## 汇总','',
    '| 分组 | 请求 | 失败 | 空响应 | 重试 | 输入 | 缓存读 | 缓存写 | 输出 | 总量 | 命中率 | 平均毫秒 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    summaryRow('总计',summary),...groups.map(g=>summaryRow(label(g),g)),'',
    '## 逐次请求','',
    '| 时间 | 轮次 | 会话 | 用户 | 触发 | 角色 | 阶段 | 模型 | 尝试 | 结果 | 传输 | 毫秒 | 输入 | 缓存读 | 缓存写 | 输出 | 推理 | 总量 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows,'',
  ];
  return lines.join('\n');
}
