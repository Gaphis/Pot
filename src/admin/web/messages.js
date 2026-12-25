import { $, element, notice, stamp } from './dom.js';
async function openImage(view, button) {
  button.disabled = true;
  try {
    const response = await fetch('/api/images/' + view.digest, { headers: { 'X-Pot': 'admin' } });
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
  const labels = { message: '', quote: '引用', forward: '合并转发' };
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
  let lastDisplay = '';
  $('photoClose').onclick = () => $('photoPanel').close();
  $('clear').onclick = () => {
    if (confirm('清空管理台全部实时消息？会话历史会保留。')) return act('clear', { channel: 'live' });
  };

  let current;
  let filter = 'all';
  const search = $('messageSearch');
  const buttons = Array.from($('messageFilter').children);
  for (const button of buttons) {
    button.onclick = () => {
      filter = button.dataset.kind;
      for (const other of buttons) other.setAttribute('aria-pressed', String(button === other));
      if (current) render(current);
    };
  }
  search.oninput = () => { if (current) render(current); };
  function render(state) {
    current = state;
    const query = search.value.trim().toLowerCase();
    const rows = state.entries.live.filter(entry => (filter === 'all' || entry.type === filter) &&
      (!query || (labelText(entry.label || '') + ' ' + entry.text).toLowerCase().includes(query)));
    const filtered = !!query || filter !== 'all';
    $('empty').querySelector('h3').textContent = filtered ? '没有匹配的消息' : '等待接收消息';
    $('empty').querySelector('p').textContent = filtered ? '试试其他关键词或消息类型。' : '只显示允许读取的会话。';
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
        '　' + labelText(task.group) + ' · ' + task.name + ' · ' + task.stage + pages;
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
    const vision = state.agentModels?.vision;
    if (images)
      $('imageStats').textContent =
        '原图识别 · ' +
        (vision ? (vision.images ? vision.model : '已暂停') : 'DeepSeek Flash') +
        ' · 最长缓存 ' + (images.hours ?? 168) + ' 小时 · 当前 ' +
        images.files +
        ' 张（' +
        (images.bytes / 1048576).toFixed(1) +
        ' MiB） · 本次识别 ' +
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
    const key = JSON.stringify([rows, ...labels.entries]);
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
          panel.append(element('summary', labelText(e.text)));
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
          panel.append(element('summary', labelText(e.text)));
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
        if (!['user', 'bot'].includes(e.type)) return element('p', labelText(e.text), e.type);
        const div = element('div', '', 'message ' + e.type);
        div.append(element('span', labelText(e.label) + ' · ' + stamp(e.time)), element('p', e.text));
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
