import { tracePreview } from './trace-export.js';
import { adminFetch } from './access.js';
import { $, element, notice, stamp } from './dom.js';
async function openImage(view, button) {
  button.disabled = true;
  try {
    const response = await adminFetch('/api/images/' + view.digest);
    if (!response.ok) return notice('图片已过期或不在当前消息列表中。');
    const src = URL.createObjectURL(await response.blob());
    const panel = $('photoPanel');
    $('photo').src = src;
    $('caption').textContent = view.summary;
    panel.onclose = () => {
      URL.revokeObjectURL(src);
      $('photo').removeAttribute('src');
    };
    panel.showModal();
  } catch {
    notice('无法打开缓存图片。');
  } finally {
    button.disabled = false;
  }
}
function renderTranscript(nested) {
  const details = element('details', '', 'transcript');
  const roots = nested.rows.filter((r) => !r.path.includes('.')).length;
  const quotes = nested.rows.filter((r) => r.kind === 'quote').length;
  details.append(
    element(
      'summary',
      '外层 ' +
        roots +
        ' 条 · 共 ' +
        nested.rows.length +
        ' 项 · 引用 ' +
        quotes +
        ' · 附件 ' +
        nested.attachments.length +
        (nested.clipped ? ' · 已截断' : ''),
    ),
  );
  const body = element('div', '', 'transcriptList');
  const labels = { message: '', parallel: '并行', quote: '引用', forward: '合并转发' };
  for (const m of nested.rows) {
    const row = element('div', '', 'transcriptRow');
    const tags = nested.attachments
      .filter((a) => a.path === m.path)
      .map((a) => (a.kind === 'image/gif' ? '动图' : a.kind.startsWith('image') ? '图片' : '附件'));
    row.append(
      element('b', [m.path, labels[m.kind], m.sender, ...tags].filter(Boolean).join(' · ')),
      element('div', m.text),
    );
    let block = row;
    for (let depth = 1; depth < Math.min(m.path.split('.').length, 6); depth++) {
      const parent = element('div', '', 'transcriptIndent');
      parent.append(block);
      block = parent;
    }
    body.append(block);
  }
  details.append(body);
  return details;
}

export function messagePanel({ act }, labels) {
  const { labelText } = labels;
  const preview=tracePreview();
  let lastDisplay = '';
  $('photoClose').onclick = () => $('photoPanel').close();
  $('clear').onclick = () => {
    if (confirm('清空管理台全部实时消息？会话历史会保留。')) return act('clear', { channel: 'live' });
  };

  let current;
  let filter = 'all';
  const search = $('messageSearch');
  const buttons = Array.from($('messageFilter').children);
  function select(kind) {
    filter = kind;
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.kind===kind));
    if (current) render(current);
  }
  function showTurn(id) {
    search.value=id;
    select('all');
  }
  $('clearTrace').onclick=()=>showTurn('');
  for (const button of buttons) button.onclick=()=>select(button.dataset.kind);
  search.oninput = () => { if (current) render(current); };
  function render(state) {
    current = state;
    const query = search.value.trim().toLowerCase();
    const keyText=query.replace(/^#/,'');
    const ids=keyText.length>=8 ? new Set([
      ...state.entries.live,...(state.entries.log??[]),...(state.turnIndex??[]),...(state.usage?.recent??[]),
      ...(state.usage?.diagnostics??[]),...(state.background??[]),
    ].flatMap(e=>e.turnId?.startsWith(keyText) ? [e.turnId] : [])) : undefined;
    const trace=ids?.size===1 ? [...ids][0] : undefined;
    const candidates=trace ? [...state.entries.live,...(state.entries.log??[])].filter(e=>e.turnId===trace)
      .sort((a,b)=>a.time-b.time) : state.entries.live;
    const rows = candidates.filter(entry => (filter === 'all' || entry.type === filter) &&
      (trace || !query || (entry.turnId && ('#'+entry.turnId).includes(query)) ||
        (labelText(entry.label || '')+' '+entry.text).toLowerCase().includes(query)));
    $('turnTrace').hidden=!trace;
    preview(state,trace);
    if (trace) {
      const calls=(state.usage?.recent??[]).filter(r=>r.turnId===trace);
      const sum=key=>calls.reduce((total,row)=>total+(row[key]??0),0);
      const errors=(state.usage?.diagnostics??[]).filter(r=>r.turnId===trace && r.failed);
      const jobs=(state.background??[]).filter(job=>job.turnId===trace);
      const stats=calls.length ? ['近期记录 '+calls.length+' 次调用','已知非缓存输入 '+sum('uncached'),
        '缓存读取 '+sum('cacheRead'),sum('splitCalls') && '已知推理 '+sum('reasoningTokens'),
        sum('missing') && '未返回用量 '+sum('missing')+' 次'] : [];
      const saved=state.turnIndex?.find(row=>row.turnId===trace);
      if (saved) {
        const gate={passed:'门控通过',declined:'门控未选择参与',threshold:'兴趣未达门槛',closed:'续聊已结束',observed:'仅门控',skipped:'门控跳过'};
        const status={running:'处理中',completed:'已结束',cancelled:'已取消',failed:'失败',interrupted:'重启中断'};
        const delivery={receipt:'已发回执',result:'已发结果',repeat:'已复读'};
        const timers={sent:'定时投递成功',unchanged:'已检查，无需提醒',cancelled:'定时任务取消',
          retrying:'等待重试',failed:'定时执行失败',unconfirmed:'投递未确认'};
        stats.push(timers[saved.timer]);
        stats.push(new Date(saved.time).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}),status[saved.state],gate[saved.gate],saved.silent?'主模型静默':'',delivery[saved.delivery],saved.failure);
        if (!calls.length) stats.push('留存 '+saved.calls+' 次调用 · '+saved.tokens+' tokens');
      }
      if (errors.length) stats.push('保留的失败尝试 '+errors.length+' 次 · '+errors.map(r=>r.failureCode).filter(Boolean).join('、'));
      for (const job of jobs) stats.push(job.name+' · '+job.stage);
      $('turnStats').textContent=['轮次 #'+trace.slice(0,8),...stats].filter(Boolean).join(' · ');
    }
    const filtered = !!query || filter !== 'all';
    $('empty').querySelector('h3').textContent = trace ? '当前消息窗口没有此轮的匹配行' : filtered ? '没有匹配的消息' : '等待接收消息';
    $('empty').querySelector('p').textContent = trace ? '上方仍显示该轮保留的诊断或用量。' : filtered ? '试试其他关键词或消息类型。' : '只显示允许读取的会话。';
    const a = state.aggregation;
    $('aggregation').textContent =
      '普通群聊 ' + a.windowMs / 1000 + ' 秒或满 ' + a.maxBatch + ' 条提交' +
      (a.windowMs === a.maxWaitMs ? '。' : '，最长等 ' + a.maxWaitMs / 1000 + ' 秒。') +
      (a.directWindowMs ? '@ 和私聊合并同一人的补充，每次等 ' + a.directWindowMs / 1000 +
        ' 秒，从首条起最多 ' + a.maxDirectWaitMs / 1000 + ' 秒。' : '') +
      '门控和主回复各有独立上下文。' +
      (state.scheduling
        ? '最多同时处理 ' +
          state.scheduling.parallelGroups +
          ' 个会话，普通批次等待超过 ' +
          state.scheduling.maxBatchAgeMs / 1000 +
          ' 秒只保留上下文。'
        : '');
    for (const task of state.background ?? []) {
      const w = task.web;
      const pages = w?.candidates
        ? '（已尝试 ' + w.attempted + '/' + w.candidates + '，已读 ' + w.pages + ' 页）'
        : '';
      $('aggregation').textContent +=
        '　' + (task.turnId ? '#'+task.turnId.slice(0,8)+' · ' : '') + labelText(task.group) + ' · ' + task.name + ' · ' + task.stage + pages;
    }
    $('profile').textContent = state.modelReady ? state.model : '模型未就绪';
    $('profile').title =
      state.profile === 'pi' ? 'Pi · ' + state.provider + ' / ' + state.model : state.model;
    const web = state.webSearch;
    $('searchStats').hidden = !web;
    if (web)
      $('searchStats').textContent =
        ('fetches' in web
          ? 'WebFetch · ' +
            (state.agentModels?.web?.model ?? state.model) +
            ' · 委托 ' +
            web.calls +
            ' · 搜索 ' +
            web.searches +
            ' · 读取 ' +
            web.fetches
          : '联网搜索 · DeepSeek · 本次请求 ' + web.calls) +
        ' · 有结果 ' +
        web.found +
        ' · 无结果 ' +
        web.empty +
        ' · 失败 ' +
        web.failed +
        ' · 已拦截 ' +
        web.blocked +
        ('partial' in web ? ' · 部分成功 ' + web.partial + ' · 已取消 ' + web.cancelled : '');
    $('voiceStats').hidden = !state.voiceEnabled;
    const images = state.official && state.images;
    $('imageStats').hidden = !images;
    if (images)
      $('imageStats').textContent =
        '原图识别 · ' +
        (images.resolver ?? '未启用') + (images.resolver && !images.ready ? '（未就绪）' : '') +
        ' · 原图最长保留 ' + (images.hours ?? 168) + ' 小时 · 当前 ' +
        images.files +
        ' 张（' +
        (images.bytes / 1048576).toFixed(1) +
        ' MiB） · 可复用摘要 ' + (images.summaries ?? 0) + ' 条 · 本次识别 ' +
        images.recognized +
        ' · 复用 ' +
        images.reused +
        ' · 失败 ' +
        images.failed +
        ' · 补查 ' +
        images.detailCalls +
        ' · 补查复用 ' +
        images.detailHits +
        ' · 补查失败 ' +
        images.detailFailures +
        (images.warning ? ' · ' + images.warning : '');
    if (images?.contexts) {
      const count = images.contexts.reduce((sum, context) => sum + context.records, 0);
      $('imageStats').textContent += ' · 识别上下文 ' + images.contexts.length + ' 个 / ' + count + ' 条摘记';
    }
    const key = JSON.stringify([rows,trace,...labels.entries]);
    function mark(parent,entry) {
      if (trace || !entry.turnId) return parent;
      const button=element('button','#'+entry.turnId.slice(0,8),'turnLink');
      button.title='筛选轮次 '+entry.turnId;
      button.type='button';
      button.onclick=()=>showTurn(entry.turnId);
      parent.append(button);
      return parent;
    }
    const list = $('messages');
    const follow = !list.clientHeight || list.scrollHeight - list.scrollTop - list.clientHeight < 64;
    if (key === lastDisplay) return;
    lastDisplay = key;
    $('empty').hidden = !!rows.length;
    $('messages').hidden = !rows.length;
    const openChecks = new Set(
      [...$('messages').querySelectorAll('[data-check][open]')].map((el) => el.dataset.check),
    );
    $('messages').replaceChildren(
      ...rows.map((e) => {
        if (e.search) {
          const panel = element('details', '', 'transcript imageCheck');
          panel.dataset.check = String(e.time) + '-web';
          panel.open = openChecks.has(panel.dataset.check);
          panel.append(mark(element('summary', labelText(e.text)),e));
          const body = element('div', '', 'transcriptList');
          if (e.search.query) body.append(element('div', e.search.query, 'transcriptRow'));
          for (const hit of e.search.links) {
            const url = new URL(hit.url);
            if (!['https:', 'http:'].includes(url.protocol)) continue;
            const row = element('div', '', 'transcriptRow');
            const a = element('a', hit.title);
            a.href = url.href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            row.append(
              element('b', [url.hostname, hit.date].filter(Boolean).join(' · ')),
              element('br', ''),
              a,
            );
            body.append(row);
          }
          panel.append(body);
          return panel;
        }
        if (e.check) {
          const panel = element('details', '', 'transcript imageCheck');
          panel.dataset.check = String(e.time);
          panel.open = openChecks.has(panel.dataset.check);
          panel.append(mark(element('summary', labelText(e.text)),e));
          const body = element('div', '', 'transcriptList');
          const statuses = {
            candidate: '候选',
            observed: '可见证据',
            unknown: '依据不足',
            ambiguous: '需要澄清',
            missing: '缺失',
            unavailable: '不可用',
          };
          for (const item of e.check.status === 'album' ? e.check.items : [e.check]) {
            const row = element('div', '', 'transcriptRow');
            row.append(
              element(
                'b',
                [
                  item.index && '图 ' + item.index,
                  item.path && '路径 ' + item.path,
                  statuses[item.status],
                  item.label,
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
              element('div', item.basis),
            );
            body.append(row);
          }
          panel.append(body);
          return panel;
        }
        if (!['user', 'bot'].includes(e.type)) return mark(element('p', labelText(e.text), e.type),e);
        const div = element('div', '', 'message ' + e.type);
        const name=labelText(e.label) + ' · ' + stamp(e.time) + (e.delivery==='receipt' ? ' · 回执' : '');
        div.append(mark(element('span',name),e), element('p', e.text));
        if (e.nested) div.append(renderTranscript(e.nested));
        for (const view of e.images ?? []) {
          const block = element('div', '', 'imageResult');
          const type =
            view.frames > 1
              ? '动图 · ' +
                view.frames +
                ' 帧 · ' +
                (view.samples > 1 ? '原图及 ' + (view.samples - 1) + ' 张采样帧' : '仅静态画面')
              : '图片识别';
          block.append(
            element('small', [view.path, type, view.reused ? '缓存复用' : ''].filter(Boolean).join(' · ')),
          );
          block.append(element('div', view.summary));
          if (view.digest) {
            const button = element('button', '查看原图');
            button.onclick = () => openImage(view, button);
            block.append(button);
          }
          div.append(block);
        }
        return div;
      }),
    );
    if (follow) list.scrollTop = list.scrollHeight;
  }
  return render;
}
