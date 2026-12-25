import { $, element, stamp, number } from './dom.js';

export function usagePanel({ scopeTitle }) {
  let state;
  const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
  const ranges = { today: '今日合计', session: '本次运行', all: '累计用量' };
  const roles = {
    outbound: '出站检查',
    personality: '人格更新',
    mention: '@ 关联抽取',
    web: 'WebFetch',
    draw: '普通绘图',
    mainCompact: '主回复压缩',
    detail: '原图补查',
    compact: '门控压缩',
    vision: '原图识别',
    interest: '兴趣',
    main: '主回复',
    rag: '检索',
    memory: '记忆',
  };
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
        element('small', row.provider + ' / ' + row.model),
      );
      if (recent && row.routing)
        name.append(element('small', row.routing === 'first' ? '本次运行首次使用该标识' : '沿用会话标识'));
      if (recent && row.historyPrefix) {
        const { blocks, matched, settingsChanged } = row.historyPrefix;
        const status = matched == null ? '首次分段' : settingsChanged ? '指令或工具配置变化'
          : '开头相同 ' + matched + ' / ' + blocks + ' 段';
        name.append(element('small', '本地历史 · ' + status));
      }
      if (recent && typeof row.voiceDeclared === 'boolean')
        name.append(element('small', row.voiceDeclared ? '已携带语音工具' : '请求缺少语音工具', row.voiceDeclared ? '' : 'error'));
      if (recent && row.failed) name.append(element('small', '失败', 'error'));
      if (row.retries) name.append(element('small', recent ? '重试' : '含重试 ' + row.retries + ' 次'));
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
      ...(state.mentionContexts ?? []).map((r) => ({ ...r, mention: true })),
    ];
    $('gateUsage').hidden = !rows.length;
    if (!rows.length) return;
    $('gateLimit').textContent =
      '门控 ' +
      number.format(state.gateContextTokens) +
      ' · 主回复 ' +
      number.format(state.mainContextTokens) +
      ' · @ 关联抽取 ' +
      number.format(state.mentionContextTokens ?? 256000) +
      ' Token，分别在约 90% 时压缩。';
    const windows = state.historyWindowKiB;
    if (windows) {
      const sizes = [windows.interest, windows.main, windows.mention].map(n => n ? n + ' KiB' : '完整历史');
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
      const mode = r.mention
        ? '@ 关联抽取'
        : r.main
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
      ['原图补查', 'detail'],
      ['普通绘图', 'draw'],
      ['画像与记忆', 'memory'],
      ['检索', 'rag'],
      ['@ 关联抽取', 'mention'],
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
    showUsage();
  };
}
