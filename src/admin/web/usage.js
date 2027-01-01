import { $, element, stamp, number } from './dom.js';
import { usageRequests } from './usage-requests.js';

export function usagePanel({ scopeTitle }) {
  let state;
  const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
  const ranges = { today: '今日合计', session: '本次运行', all: '累计用量' };
  const roles = {
    outbound: '出站检查',
    personality: '人格更新',
    mention: '关联抽取（历史）',
    web: 'WebFetch',
    draw: '普通绘图',
    mainCompact: '主回复压缩',
    detail: '原图补查',
    compact: '门控压缩',
    task: '后台任务',
    stt: '语音转写',
    vision: '原图识别',
    interest: '兴趣',
    main: '主回复',
    rag: '检索',
    memory: '记忆',
  };
  const failureKinds={network:'网络',overload:'过载',api_error:'API 临时错误',rate_limit:'限流',timeout:'超时',interrupted:'中断',
    account:'账号',rejected:'拒绝',unknown:'传输'};
  const failureCodes={AUTH_FAILED:'认证失败',INSUFFICIENT_BALANCE:'余额不足',NO_KEY:'凭据未配置',UNKNOWN_MODEL:'模型不可用',
    RATE_LIMITED:'限流',NETWORK_ERROR:'网络错误',TIMEOUT:'超时',
    BRIDGE_EXIT:'Pi 中断',BUSY:'繁忙',PROVIDER_ERROR:'服务失败',PROTOCOL_ERROR:'协议异常',INCOMPLETE:'未完成',
    EMPTY_RESPONSE:'空响应',DISABLED:'未就绪',CANCELLED:'已中断',WEB_SEARCH_RESPONSE:'搜索响应异常',
    INVALID_MAIN_JSON:'JSON 错误',INVALID_MAIN_SCHEMA:'字段错误',INVALID_MODEL_OUTPUT:'输出无效',
    PROFILE_INVALID:'画像无效',VOICE_CAPABILITY:'语音调用无效',TOO_LARGE:'内容过大',MODEL_ERROR:'调用异常'};
  function failureText(row) {
    const parts=[];
    if(row.failed)parts.push(row.retryDelayMs==null?'最终失败':'失败，等待重试');
    else if((row.attempt??1)>1 || row.retryCause)parts.push('重试成功');
    const code=row.failureCode ?? row.retryCause;
    if(code && failureCodes[code])parts.push(failureCodes[code]+'（'+code+'）');
    if(row.gateIssue)parts.push(row.gateIssue);
    if(row.transport?.kind && failureKinds[row.transport.kind])parts.push(failureKinds[row.transport.kind]);
    if(Number.isInteger(row.transport?.status))parts.push('HTTP '+row.transport.status);
    if((row.attempt??1)>1)parts.push('第 '+row.attempt+' 次');
    if(Number.isInteger(row.retryDelayMs))parts.push(row.retryDelayMs<1000?'即将重试':(row.retryDelayMs/1000).toFixed(1)+' 秒后重试');
    return parts.join(' · ');
  }
  let range = 'today';
  function parts(row) {
    const split = row.hitRate != null;
    return {
      uncached: split ? number.format(row.uncached) : '—',
      cacheRead: split ? number.format(row.cacheRead) : '—',
      cacheWrite: split ? number.format(row.cacheWrite) : '—',
      outputTokens: row.calls > row.missing ? number.format(row.output) : '—',
      totalTokens: row.calls && row.missing === row.calls ? '—' : number.format(row.totalTokens),
      hitRate: split ? percent.format(row.hitRate) : '—',
    };
  }
  const diagnosticTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  const reports=usageRequests({scopeTitle,roles,failureText,diagnosticTime});
  function showDiagnostics(rows) {
    $('modelDiagnostics').hidden=!rows.length;
    $('diagnosticCount').textContent='最近 '+rows.length+' 条 · 北京时间';
    const table=element('table','');
    const header=table.createTHead().insertRow();
    for (const label of ['时间','角色','耗时','用量','本次结果']) header.append(element('th',label));
    const body=table.createTBody();
    for (const row of rows) {
      const tr=body.insertRow();
      for (const value of [diagnosticTime.format(row.time),roles[row.role]+(row.turnId?' · #'+row.turnId.slice(0,8):''),row.durationMs+' ms',
        row.missing?'未返回':'已返回',failureText(row) || '调用成功，未返回用量']) tr.insertCell().textContent=value;
    }
    $('diagnosticEvents').replaceChildren(table);
  }
  function usageTable(container, rows, recent) {
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    const titles = ['角色 / 模型', '调用', '非缓存', '缓存读', '缓存写', '未拆分', '输出', '总量', '命中率'];
    if (recent) {
      titles.unshift('时间');
      titles[2] = '耗时';
    }
    for (const title of titles) head.append(element('th', title));
    const body = table.createTBody();
    for (const row of rows) {
      const data = parts(row);
      const tr = body.insertRow();
      if (recent) tr.insertCell().textContent = stamp(row.time);
      const name = tr.insertCell();
      const label =
        row.role === 'main'
          ? ({
              chat: '主回复',
              accepted: '主回复 · 绘图接单',
              finished: '主回复 · 成图配文',
              full: '主回复 · 队满说明',
            }[row.task] ?? '主回复 · 未细分')
          : roles[row.role];
      name.append(
        element(
          'b',
          row.gateGroup
            ? (row.role === 'interest' ? '仅门控' : label) + ' · ' + scopeTitle(row.gateGroup)
            : label,
        ),
        element('small', [row.bridge,row.provider,row.model].filter(Boolean).join(' / ')),
      );
      if (recent && row.turnId) {
        const trace=element('small','轮次 #'+row.turnId.slice(0,8));
        trace.title=row.turnId;
        name.append(trace);
      }
      if (recent && row.routing)
        name.append(element('small', row.routing === 'first' ? '本次运行首次使用该标识' : '沿用会话标识'));
      if (recent && row.historyPrefix) {
        const {blocks, matched, settingsChanged, instructionsChanged, toolsChanged, tailTools}=row.historyPrefix;
        const {sessionTag,phase,firstDifference,added=[],removed=[],layoutChanged}=row.historyPrefix;
        const stage={gate:'门控',initial:'首轮',followUp:'跟进',scheduled:'定时',schedule:'定时管理',feedback:'工具反馈'}[phase];
        const first={instructions:'指令或模型',headTools:'头部工具',history:'历史块 '+(matched+1),
          tailTools:'尾部工具',turn:'本轮内容',same:'无变化'}[firstDifference];
        const status=!blocks ? '单段请求' : matched==null || layoutChanged ? '首次分段':'开头相同 '+matched+' / '+blocks+' 段';
        if (sessionTag) name.append(element('small',['会话 '+sessionTag,stage,layoutChanged && '分段方式变化',
          first && '首处差异 · '+first].filter(Boolean).join(' · ')));
        if (added.length || removed.length) name.append(element('small',[
          added.length && '新增 '+added.join('、'),removed.length && '移除 '+removed.join('、')].filter(Boolean).join(' · ')));
        const changes=[instructionsChanged && '指令或模型变化',toolsChanged && '工具清单变化',
          settingsChanged && !instructionsChanged && !toolsChanged && '指令或工具配置变化',tailTools && '工具后置'];
        name.append(element('small',['本地历史',status,...changes].filter(Boolean).join(' · ')));
      }
      if (recent && typeof row.voiceDeclared === 'boolean')
        name.append(element('small', row.voiceDeclared ? '已携带语音工具' : '请求缺少语音工具', row.voiceDeclared ? '' : 'error'));
      const failure=recent && failureText(row);
      if(failure)name.append(element('small',failure,row.failed ? 'error' : 'positive'));
      if (!recent && row.failed) {
        name.append(element('small','失败尝试 '+number.format(row.failed)+' 次','error'));
        const reasons=Object.entries(row.failures ?? {}).map(([code,n])=>(failureCodes[code] ?? code)+' × '+n);
        if (reasons.length) name.append(element('small','本次运行内 · '+reasons.join('、')));
      }
      if (row.splitCalls) name.append(element('small','推理 '+number.format(row.reasoningTokens)+
        ' · 其余输出 '+number.format(row.splitOutput-row.reasoningTokens)+
        (recent ? '' : ' · 拆分 '+row.splitCalls+' 次')));
      if (!recent && row.missing) name.append(element('small','未返回用量 '+row.missing+' 次'+
        (row.overlapSamples===row.calls ? ' · 其中失败 '+row.failedMissing+' 次' : '')));
      if (row.retries) name.append(element('small', recent ? '重试' : '含重试 ' + row.retries + ' 次'));
      if (!recent && row.retryTokens) name.append(element('small','重试用量 '+number.format(row.retryTokens)+
        ' · 非缓存输入 '+number.format(row.retryUncached)));
      if (!recent && row.singleCalls) name.append(element('small','单段请求 '+row.singleCalls+
        ' 次 · 单段间工具变化 '+row.singleToolChanges+' 次 · 非缓存 '+number.format(row.singleUncached)+
        ' · 缓存读取 '+number.format(row.singleRead)));
      if (!recent && row.layoutSwitches) name.append(element('small','分段方式变化 '+row.layoutSwitches+' 次'));
      if (!recent && (row.prefixFirst || row.prefixHeadChanges || row.prefixTailChanges))
        name.append(element('small','首次分段 '+(row.prefixFirst??0)+' 次 · 头部工具变化 '+(row.prefixHeadChanges??0)+
          ' 次 · 仅尾部工具变化 '+(row.prefixTailChanges??0)+' 次（新记录）'));
      if (!recent && row.prefixChecks) name.append(element('small','指令或工具变化 '+row.prefixChanges+' / '+row.prefixChecks+' 次对比'+
        ' · 工具变化 '+(row.prefixToolChanges??0)+' 次 · 首段不匹配 '+(row.prefixResets??0)+' 次'));
      const values = [
        recent ? row.durationMs + ' ms' : number.format(row.calls),
        data.uncached,
        data.cacheRead,
        data.cacheWrite,
        row.calls > row.missing ? number.format(row.unclassified) : '—',
        data.outputTokens,
        data.totalTokens,
        data.hitRate,
      ];
      for (const value of values) tr.insertCell().textContent = value;
    }
    container.replaceChildren(table);
  }
  function showGateContexts() {
    const rows = [
      ...(state.gateContexts ?? []),
      ...(state.mainContexts ?? []).map((r) => ({ ...r, main: true })),
    ];
    $('contextUsage').hidden = !rows.length;
    if (!rows.length) return;
    $('gateLimit').textContent =
      '门控 ' +
      number.format(state.gateContextTokens) +
      ' · 主回复 ' +
      number.format(state.mainContextTokens) +
      ' Token，分别在约 90% 时压缩。';
    const windows = state.historyWindowKiB;
    if (windows) {
      const sizes = [windows.interest, windows.main].map(n => n ? n + ' KiB' : '完整历史');
      $('gateLimit').textContent += ' 每次随请求附带的历史目标依次为 ' + sizes.join('、') +
        '。本轮消息和引用优先，较早内容只附摘录。';
    }
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const title of [
      '会话',
      '启动后恢复条数',
      '当前保留条数',
      '上次提交条数',
      '上次省略原文条数',
      '上次输入 Token',
      '摘要覆盖条数',
      '压缩次数',
      '其中模型压缩',
      '超长批次截短',
    ])
      head.append(element('th', title));
    const body = table.createTBody();
    const observed = new Set(state.observations.map((o) => o.label));
    for (const r of rows) {
      const tr = body.insertRow();
      const mode = r.main
          ? '主回复'
          : observed.has(r.label)
            ? '门控（只读）'
            : '门控';
      for (const value of [
        mode + ' · ' + scopeTitle(r.label),
        number.format(r.restored ?? 0),
        number.format(r.retained),
        number.format(r.messages),
        number.format(r.omitted ?? 0),
        r.inputTokens == null ? '—' : number.format(r.inputTokens),
        number.format(r.summarized),
        number.format(r.compactions),
        number.format(r.refined),
        number.format(r.clippedBatches),
      ]) {
        tr.insertCell().textContent = value;
      }
    }
    $('gateTable').replaceChildren(table);
  }

  function composition(totals) {
    const entries = [
      ['uncached', '非缓存输入'], ['cacheRead', '缓存读取'], ['cacheWrite', '缓存写入'],
      ['unclassified', '未拆分输入'], ['output', '输出'],
    ].filter(([key]) => totals[key] > 0);
    const count = entries.reduce((n, [key]) => n + totals[key], 0);
    $('composition').hidden = !count;
    if (!count) return;
    $('tokenBar').replaceChildren(...entries.map(([key]) => {
      const part = element('span', '', key);
      part.style.flexGrow = String(totals[key]);
      return part;
    }));
    $('tokenLegend').replaceChildren(...entries.map(([key, label]) => {
      const part = element('span', label + ' ' + percent.format(totals[key] / count), key);
      part.title = number.format(totals[key]) + ' Token';
      return part;
    }));
  }
  function showUsage() {
    if (!state?.usage) return;
    const usage = state.usage;
    const totals = usage[range];
    $('periodLabel').textContent = ranges[range];
    const values = parts(totals);
    values.hitRate = parts(totals.chat).hitRate;
    for (const [key, value] of Object.entries(values)) $(key).textContent = value;
    if (!$('usage').open) return;
    composition(totals);
    const ratio = (r) =>
      r.hitRate == null
        ? '暂无样本'
        : (r.hitRate * 100).toFixed(2) + '%（' + number.format(r.calls) + ' 次）';
    $('cacheBreakdown').textContent = [
      ['门控', 'interest'],
      ['主回复', 'main'],
      ['绘图接单与配文', 'drawingText'],
      ['原图识别', 'vision'],
      ['后台任务', 'task'],
      ['语音转写', 'stt'],
      ['原图补查', 'detail'],
      ['普通绘图', 'draw'],
      ['画像与记忆', 'memory'],
      ['检索', 'rag'],
      ['关联抽取（历史）', 'mention'],
      ['人格更新', 'personality'],
      ['出站检查', 'outbound'],
      ['门控压缩', 'compact'],
      ['主回复压缩', 'mainCompact'],
      ['WebFetch', 'web'],
    ]
      .filter(([,key]) => totals[key]?.calls > 0)
      .map(([name, key]) => name + ' ' + ratio(totals[key]))
      .concat('全部角色 ' + ratio(totals))
      .join(' · ');
    $('cacheBreakdown').hidden = !totals.calls;
    const gate=totals.interest;
    $('gateUsage').hidden=!gate?.calls;
    if (gate?.calls) {
      const share=totals.uncached ? percent.format(gate.uncached/totals.uncached) : '暂无拆分';
      const reasoning=gate.splitCalls ? number.format(gate.reasoningTokens)+' Token（'+gate.splitCalls+' 次返回拆分）' : '未返回拆分';
      $('gateUsage').textContent='门控占已知非缓存输入 '+share+' · 推理 '+reasoning+
        ' · 缓存读取 '+number.format(gate.cacheRead)+' Token · 未返回用量 '+gate.missing+' 次';
    }
    showGateContexts();
    for (const b of $('period').children) b.setAttribute('aria-pressed', b.dataset.range === range);
    $('calls').textContent =
      '模型调用 ' +
      number.format(totals.calls) +
      ' 次 · 输入合计 ' +
      (totals.calls && totals.calls === totals.missing ? '—' : number.format(totals.inputTokens)) +
      (totals.retries ? ' · 含重试 ' + number.format(totals.retries) + ' 次' : '') +
      (totals.failed ? ' · 失败 ' + totals.failed + ' 次' : '');
    const warnings = [
      usage.warning,
      totals.missing ? totals.missing + ' 次调用未返回用量，未计入 Token 总数。' : '',
      totals.unclassified ? '有 ' + number.format(totals.unclassified) + ' 个输入 Token 未拆分缓存。' : '',
    ].filter(Boolean);
    if (state.contextWarning) warnings.push(state.contextWarning);
    $('usageWarning').hidden = !warnings.length;
    $('usageWarning').textContent = warnings.join(' ');
    if (totals.rows.length) usageTable($('roleUsage'), totals.rows, false);
    else $('roleUsage').replaceChildren(element('p', '所选时段暂无模型调用。', 'note'));
    showDiagnostics(usage.diagnostics ?? []);
    $('latestUsage').hidden = usage.recent.length === 0;
    if (usage.recent.length) usageTable($('usageEvents'), usage.recent, true);
  }
  $('usage').ontoggle = showUsage;
  for (const b of $('period').children)
    b.onclick = () => {
      range = b.dataset.range;
      showUsage();
    };

  return (data) => {
    state = data;
    reports(data);
    showUsage();
  };
}
