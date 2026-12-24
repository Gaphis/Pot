import { $, element, prettyDate } from './dom.js';

const kinds = { image:'图片', audio:'音频', video:'视频', file:'文件', forward:'转发', face:'表情', sticker:'表情包' };

function row(item) {
  const entry = element('div', '', 'archiveRow');
  const sender = item.sender ?? '机器人';
  const meta = [prettyDate(item.at), sender, item.id.slice(0,10)];
  if (item.reply) meta.push('回复 ' + item.reply.slice(0,10));
  if (item.mentioned) meta.push('@机器人');
  entry.append(element('small', meta.join(' · ')));
  if (item.text) entry.append(element('p', item.text + (item.clipped ? '…' : '')));
  for (const media of item.media) {
    const title = (media.quoted ? '引用' : '') + (kinds[media.kind] ?? '附件');
    const info = element('small', title + (media.sha256 ? ' · SHA-256 ' : ' · ID '));
    info.append(element('code', media.sha256 ?? media.id));
    entry.append(info);
  }
  return entry;
}

export function archivePanel({ scopeTitle }) {
  const panel = $('archivePanel'), select = $('archiveGroup'), search = $('archiveQuery');
  const rows = $('archiveRows'), status = $('archiveStatus'), older = $('archiveOlder');
  const latest = $('archiveLatest');
  let signature, before, pending;
  function clear() {
    pending?.abort();
    pending = undefined;
    before = undefined;
    rows.replaceChildren();
    older.hidden = latest.hidden = true;
    status.textContent = '';
  }
  async function read(cursor) {
    clear();
    if (!panel.open) return;
    if (!select.value) {
      status.textContent = '当前没有允许读取的群聊。';
      return;
    }
    latest.hidden = !cursor;
    const request = pending = new AbortController();
    status.textContent = '正在读取…';
    try {
      const response = await fetch('/api/group-messages', {
        method:'POST', headers:{'Content-Type':'application/json','X-Pot':'admin'},
        signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)]),
        body:JSON.stringify({group:select.value,query:search.value.trim(),before:cursor}),
      });
      const data = await response.json();
      if (request.signal.aborted) return;
      if (!response.ok) throw new Error(data.error);
      rows.replaceChildren(...data.items.map(row));
      rows.scrollTop = 0;
      before = data.before;
      older.hidden = !before;
      status.textContent = data.items.length ? '本页 ' + data.items.length + ' 条，按接收时间倒序排列'
        : before ? '本段没有匹配消息，可继续查询更早的记录。' : '没有匹配的群消息。';
    } catch {
      if (!request.signal.aborted) status.textContent = '无法读取该群记录，请检查连接和读取权限。';
    }
  }
  panel.ontoggle = () => panel.open ? read() : clear();
  select.onchange = () => { search.value = ''; void read(); };
  search.oninput = clear;
  $('archiveForm').onsubmit = e => { e.preventDefault(); void read(); };
  older.onclick = () => read(before);
  latest.onclick = () => read();
  return state => {
    $('archiveRetention').textContent = state.archiveRetentionDays
      ? '本机保留最近 ' + state.archiveRetentionDays + ' 天的正文，访问时分批清理过期记录。'
      : '正文长期保存在本机。';
    const groups = (state.archiveGroups ?? []).map(g => [g.key, g.label || scopeTitle(g.scope)]);
    const key = JSON.stringify(groups);
    if (key === signature) return;
    signature = key;
    const current = select.value;
    select.replaceChildren(...groups.map(([id, name]) => {
      const option = element('option', name);
      option.value = id;
      return option;
    }));
    $('archiveForm').hidden = !groups.length;
    if (current && groups.some(([id]) => id === current)) {
      select.value = current;
      return;
    }
    clear();
    search.value = '';
    select.value = groups[0]?.[0] ?? '';
    if (!groups.length) status.textContent = '当前没有允许读取的群聊。';
    else if (panel.open) void read();
  };
}
