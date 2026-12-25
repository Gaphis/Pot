import { $, element, prettyDate } from './dom.js';

const kinds = { image:'图片', audio:'音频', video:'视频', file:'文件', forward:'转发', face:'表情', sticker:'表情包' };

function row(item) {
  const entry = element('div', '', 'archiveRow');
  const sender = item.sender ?? '机器人';
  const meta = [prettyDate(item.at), sender, item.id.slice(0,10)];
  if (item.withdrawn) meta.push('已撤回');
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

export function archivePanel({ scopeTitle },client) {
  const panel = $('archivePanel'), select = $('archiveGroup'), search = $('archiveQuery');
  const rows = $('archiveRows'), status = $('archiveStatus'), older = $('archiveOlder');
  const latest = $('archiveLatest');
  const days=$('archiveDays'),save=$('archiveSave');
  const remove=$('archiveClear');
  let signature, before, pending, currentDays, boundary;
  const retained=$('retainedRows'),list=$('listRetained'),info=$('retainedStatus');
  list.onclick=async()=>{
    list.disabled=true;
    retained.replaceChildren();
    info.textContent='正在列出本机存档…';
    try {
      const res=await fetch('/api/archive-retained',{
        method:'POST',headers:{'Content-Type':'application/json','X-Pot':'admin'},
        body:'{}',signal:AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error();
      const {entries}=await res.json();
      for (const {group,through} of entries) {
        const row=element('div','','actions');
        const button=element('button','清空此群','outline');
        button.type='button';
        button.onclick=async()=>{
          if (!confirm('确认清空群存档 '+group+' 在本次列出前的消息和关联自动群画像？人工编辑区保留。此操作不可撤销。')) return;
          button.disabled=true;
          if (await client.act('archive-clear-retained',{group,through,confirmed:true},'已清空所选群存档')) {
            row.remove();
            info.textContent='已清空所选群存档。';
          } else button.disabled=false;
        };
        row.append(element('code',group),button);
        retained.append(row);
      }
      info.textContent=entries.length ? '请核对群标识后再清空。' : '没有可清理的未开放群存档。';
    } catch {
      info.textContent='无法列出本机存档，请稍后重试。';
    } finally {list.disabled=false;}
  };
  days.oninput=()=>{save.disabled=!days.value || Number(days.value)===currentDays;};
  $('archiveSettings').onsubmit=async e=>{
    e.preventDefault();
    const next=Number(days.value);
    if (!days.value || !Number.isInteger(next) || next<0 || next>3650 || next===currentDays) return;
    if (next && (!currentDays || next<currentDays) &&
        !confirm('将清理全部群中超过 '+next+' 天的消息记录，包括已撤权和已退出的群。操作不可撤销，确认继续？')) return;
    await client.act('archive-retention',{previous:currentDays,next,confirmed:true},'保留设置已保存');
  };
  remove.onclick=async()=>{
    const group=select.value;
    if (!boundary || boundary.group!==group) return;
    const through=boundary.through;
    const name=select.options[select.selectedIndex]?.textContent ?? '';
    if (!group || !confirm('确定清空「'+name+'」截至本次查询时的本机消息存档？包括搜索结果之外的记录。相关自动群画像将同步移除，人工编辑区、成员画像和模型上下文保留。操作不可撤销。')) return;
    clear();
    if (await client.act('archive-clear',{group,through,confirmed:true},'所选群存档已清空') && group===select.value)
      await read();
  };
  function clear() {
    pending?.abort();
    pending = undefined;
    before = undefined;
    boundary=undefined;
    remove.disabled=true;
    rows.replaceChildren();
    older.hidden = latest.hidden = true;
    status.textContent = '';
  }
  async function read(cursor) {
    clear();
    if (!panel.open) return;
    $('groupProfilePath').textContent = select.value ? 'memory/groups/' + select.value + '/group.md' : '';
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
      boundary={group:select.value,through:data.through};
      remove.disabled=!data.through;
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
    $('archiveSettings').hidden=!state.archiveEditable;
    const changed=currentDays!==undefined && currentDays!==state.archiveRetentionDays;
    if (currentDays!==state.archiveRetentionDays) {
      currentDays=state.archiveRetentionDays;
      days.value=String(currentDays);
      days.oninput();
      clear();
      signature=undefined;
    }
    $('archiveRetention').textContent = state.archiveRetentionDays
      ? '本机保留最近 ' + state.archiveRetentionDays + ' 天的正文，定期分批清理过期记录。'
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
    $('groupProfileGuide').hidden = !groups.length;
    if (current && groups.some(([id]) => id === current)) {
      select.value = current;
      if (changed && panel.open) void read();
      return;
    }
    clear();
    search.value = '';
    select.value = groups[0]?.[0] ?? '';
    if (!groups.length) status.textContent = '当前没有允许读取的群聊。';
    else if (panel.open) void read();
  };
}
