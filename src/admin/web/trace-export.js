import { $ } from './dom.js';

// Construct a new document. Never copy an event, label, server address,
// plugin setting, actual trace ID or arbitrary exception into the download.
const roles='interest main vision detail draw web rag memory task outbound compact mainCompact personality stt'.split(' ');
const failures=('AUTH_FAILED INSUFFICIENT_BALANCE NO_KEY UNKNOWN_MODEL RATE_LIMITED NETWORK_ERROR TIMEOUT '+
  'BRIDGE_EXIT BUSY PROVIDER_ERROR PROTOCOL_ERROR INCOMPLETE EMPTY_RESPONSE DISABLED CANCELLED WEB_SEARCH_RESPONSE '+
  'INVALID_MAIN_JSON INVALID_MAIN_SCHEMA INVALID_MODEL_OUTPUT PROFILE_INVALID VOICE_CAPABILITY TOO_LARGE IMAGE_REGION_UNSUPPORTED '+
  'OUTBOUND_BLOCKED QQ_REPLY_EXPIRED QQ_UPLOAD_850019 QQ_MATERIAL QQ_SEND_850019 QQ_DENIED MODEL_ERROR').split(' ');
const from=(values,v)=>values.includes(v)?v:undefined;
const number=n=>Number.isSafeInteger(n) && n>=0?n:undefined;
const stages='任务分析 加载任务工具 调用外部工具 合成语音 正在发回执 排队中 核对原图 查找聊天记忆 搜索来源 读取网页 总结网页 处理附件 组织回复 整理回复 更新人设 发送结果'.split(' ');

export function traceExport(state,trace) {
  const match=rows=>trace?(rows??[]).filter(x=>x.turnId===trace):[];
  const live=match(state.entries.live),log=match(state.entries.log);
  const recent=match(state.usage?.recent);
  const known=match(state.usage?.diagnostics);
  const bridges=new Map();
  function alias(value) {
    if (!value) return;
    if (!bridges.has(value)) bridges.set(value,bridges.size+1);
    return bridges.get(value);
  }
  const attempt=r=>({
    role:from(roles,r.role),bridge:alias(r.bridge),attempt:number(r.attempt),
    failed:!!r.failed,missingUsage:!!r.missing,durationMs:number(r.durationMs),
    error:from(failures,r.failureCode),retryCause:from(failures,r.retryCause),
    retryDelayMs:number(r.retryDelayMs),http:number(r.transport?.status),
    transport:from(['network','overload','api_error','rate_limit','timeout','interrupted','account','rejected','unknown'],r.transport?.kind),
    gateIssue:from(['json','schema','compact','extra','reply','focus','defer','needRag'],r.gateIssue),
    uncached:number(r.uncached),cacheRead:number(r.cacheRead),output:number(r.output),
    reasoning:number(r.reasoningTokens),
  });
  const saved=match(state.turnIndex)[0];
  const calls=recent.map(attempt);
  const involved=new Set([...recent,...known].map(r=>r.role));
  return {
    format:'pot-turn-v1',
    retained:saved && {
      timer:from(['sent','unchanged','cancelled','retrying','failed','unconfirmed'],saved.timer),
      state:from(['running','completed','cancelled','failed','interrupted'],saved.state),
      gate:from(['passed','declined','closed','threshold','observed','skipped'],saved.gate),
      silent:!!saved.silent,delivery:from(['repeat','result','receipt'],saved.delivery),
      error:from(failures,saved.failure),calls:number(saved.calls),tokens:number(saved.tokens),
    },
    coverage:{partial:true,events:live.length,logs:log.length,recentCalls:calls.length,retainedDiagnostics:known.length,
      note:'仅限保留窗口，缺失不代表未执行。诊断与近期调用可能重合。角色状态为导出时快照。'},
    decisions:live.flatMap(e=>e.decision?[{reply:!!e.decision.reply,
      mode:from(['direct','proactive','continuation'],e.decision.mode),
      score:number(e.decision.score),threshold:number(e.decision.threshold)}]:[]),
    deliveries:live.map(e=>from(['repeat','result','receipt'],e.delivery)).filter(Boolean),
    errors:[...live,...log].filter(e=>e.type==='error').map(e=>from(failures,e.failureCode)??'UNKNOWN'),
    calls,diagnostics:known.map(attempt),
    background:match(state.background).map(job=>from(stages,job.stage)??'unknown'),
    currentRoles:roles.filter(role=>involved.has(role) && state.agentModels?.[role]).map(role=>{
      const target=state.agentModels[role];
      return {role,bridge:alias(target.bridge),ready:!!target.ready,
        reason:from(['recovering','paused','offline','unconfigured','tools','images','audio','drawing'],target.reason)};
    }),
  };
}

export function tracePreview() {
  const dialog=$('tracePreview'), preview=$('traceJson');
  $('closeTrace').onclick=()=>dialog.close();
  dialog.onclose=()=>{preview.textContent='';};
  $('downloadTrace').onclick=()=>{
    if (!dialog.open || !preview.textContent) return;
    const url=URL.createObjectURL(new Blob([preview.textContent],{type:'application/json'}));
    const link=document.createElement('a');
    link.href=url;
    link.download='pot-diagnostic.json';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  return (state,trace)=>{
    $('exportTrace').onclick=()=>{
      if (!trace) return;
      preview.textContent=JSON.stringify(traceExport(state,trace),null,2);
      dialog.showModal();
    };
  };
}
