import { $, control, element, notice, prettyDate } from './dom.js';

const headers = {'X-Pot':'admin'};
const pageSize = 24;

export function stickerPanel(client, {scopeTitle}) {
  const scope = $('stickerScope'), grid = $('stickerGrid'), status = $('stickerStatus');
  const prev = $('stickerPrev'), next = $('stickerNext');
  let offset = 0, query = '', signature, instanceId, revision, active = false, pending;
  const urls = new Set();

  function clear() {
    pending?.abort();
    pending = undefined;
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
    grid.replaceChildren();
    prev.disabled = next.disabled = true;
  }

  async function preview(row, image, signal) {
    try {
      const response = await fetch('/api/stickers/' + row.scope + '/' + row.digest, {headers, signal});
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (signal.aborted) return;
      image.src = URL.createObjectURL(blob);
      urls.add(image.src);
    } catch { image.alt = '图片不可用'; }
  }

  function tile(row, signal) {
    const node = element('article', '', 'stickerTile');
    const image = element('img','');
    image.title = 'SHA-256 · '+row.digest;
    image.alt = row.tags;
    image.loading = 'lazy';
    const label = element('input','');
    label.maxLength = 240;
    label.value = row.tags;
    label.setAttribute('aria-label','描述与标签');
    const info = element('small','发送 ' + row.uses + ' 次 · ' + row.format.toUpperCase() +
      (row.seen ? ' · 收到 ' + row.seen + ' 次' : ''));
    const week = element('small','近 7 天发送 ' + row.week + ' 次');
    const last = element('small', row.lastUsed ? '上次发送 ' + prettyDate(row.lastUsed) : '尚未发送');
    const expires = element('small','预计清理 ' + prettyDate(row.expires));
    const toolbar = element('div','','stickerActions');
    const target = {scope:row.scope,digest:row.digest};
    const save = async (change={}) => {
      if (!label.value.trim()) return notice('请填写描述或标签。');
      if (await client.act('sticker-update', {
        ...target,tags:label.value.trim(),enabled:!!row.enabled,favorite:!!row.favorite,...change,
      },'表情包已更新')) void load();
    };
    toolbar.append(
      control('保存',()=>save(),'outline'),
      control(row.favorite ? '已收藏' : '收藏',()=>save({favorite:!row.favorite}),row.favorite ? 'stickerStar' : ''),
      control(row.enabled ? '停用' : '启用',()=>save({enabled:!row.enabled})),
      control('删除',async()=>{
        if (!window.confirm('从当前图库删除这张表情包？其他群的独立记录会保留。')) return;
        if (await client.act('sticker-delete',{...target,confirmed:true},'已移除')) void load();
      },'danger'),
    );
    node.append(image,label);
    if (row.needsTags) node.append(element('small','待补标签 · 暂不参与自动选图'));
    node.append(info,week,last,expires,toolbar);
    node.classList.toggle('off',!row.enabled);
    return {node,show:()=>preview(row,image,signal)};
  }

  async function load(reset=false) {
    if (!active) return;
    if (reset) offset=0;
    clear();
    const {signal}=pending=new AbortController();
    status.textContent='正在读取图库…';
    try {
      const response=await fetch('/api/sticker-list',{
        method:'POST',headers:{...headers,'Content-Type':'application/json'},
        body:JSON.stringify({scope:scope.value,query,offset}),signal,
      });
      if (!response.ok) throw new Error();
      const {items,more}=await response.json();
      if (signal.aborted) return;
      if (!items.length && offset) {offset-=pageSize;return load();}
      const cards=items.map(item=>tile(item,signal));
      grid.replaceChildren(...cards.map(c=>c.node));
      prev.disabled=offset===0;
      next.disabled=!more;
      status.textContent=items.length ? '第 '+(offset/pageSize+1)+' 页 · 本页 '+items.length+' 张' :
        query ? '未找到匹配的表情包。' : '这个图库还没有表情包。';
      const queue=cards.slice();
      const worker=async()=>{while (!signal.aborted && queue.length) await queue.shift().show();};
      await Promise.all([worker(),worker(),worker()]);
    } catch { if (!signal.aborted) status.textContent='读取失败，请检查会话权限后刷新。'; }
  }

  scope.onchange=()=>load(true);
  $('stickerRefresh').onclick=()=>load();
  prev.onclick=()=>{offset=Math.max(0,offset-pageSize);void load();};
  next.onclick=()=>{offset+=pageSize;void load();};
  $('stickerFilter').onsubmit=e=>{
    e.preventDefault();
    query=$('stickerSearch').value.trim();
    void load(true);
  };
  const upload=$('stickerUpload'),fileInput=$('stickerFile'),tagsInput=$('stickerTags');
  $('stickerImport').onsubmit=async e=>{
    e.preventDefault();
    if (upload.disabled || client.busy) return;
    const file=fileInput.files[0],tags=tagsInput.value.trim();
    if (!file || !tags || file.size>8*1024*1024) return notice('请选择不超过 8 MiB 的图片并填写标签。');
    upload.disabled=fileInput.disabled=tagsInput.disabled=true;
    upload.textContent='正在导入…';
    try {
      const data=await new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onerror=reader.onabort=()=>reject(new Error('read'));
        reader.onload=()=>resolve(String(reader.result).split(',')[1]);
        reader.readAsDataURL(file);
      });
      if (await client.act('sticker-import',{tags,data},'已导入全局图库，相同图片只保留一份')) {
        $('stickerImport').reset();
        query=$('stickerSearch').value='';
        scope.value='global';
        void load(true);
      }
    } catch { notice('无法读取图片。'); }
    finally {
      upload.disabled=fileInput.disabled=tagsInput.disabled=false;
      upload.textContent='导入全局图库';
    }
  };

  const offline=$('stickerOffline'), info=$('stickerOfflineStatus'), rows=$('stickerOfflineRows');
  let listing;
  function clearListing() {
    listing?.abort();
    rows.replaceChildren();
    info.textContent='';
    offline.disabled=false;
  }
  offline.onclick=async()=>{
    clearListing();
    const {signal}=listing=new AbortController();
    offline.disabled=true;
    try {
      const response=await fetch('/api/sticker-retained',{
        method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}',signal,
      });
      if (!response.ok) throw new Error();
      const {entries}=await response.json();
      if (signal.aborted) return;
      for (const {scope,count,token} of entries) {
        const row=element('div','','actions');
        const remove=control('清空此群',async()=>{
          if (!confirm('确认清空群 '+scope+' 的 '+count+' 张表情包及使用记录？此操作不可撤销。')) return;
          remove.disabled=true;
          if (await client.act('sticker-clear-retained',{scope,token,confirmed:true},'已清空该群表情包')) {
            row.remove();
            if (!signal.aborted) info.textContent='已清空该群表情包。';
          } else remove.disabled=false;
        },'outline');
        row.append(element('code',scope),element('span',count+' 张'),remove);
        rows.append(row);
      }
      info.textContent=entries.length ? '请核对群标识后再清空。' : '没有可清理的未开放群。';
    } catch { if (!signal.aborted) info.textContent='读取失败，请稍后重试。'; }
    finally { if (!signal.aborted) offline.disabled=false; }
  };

  return (data,page)=>{
    if (!data || page!=='stickers') {
      if (active) { clear();clearListing(); }
      active=false;
      return;
    }
    const stats=data.stickerStats;
    $('stickerStats').textContent=stats ?
      '本次运行 · 全部会话 · 主 Agent 可用 '+stats.offered+' 次，选择 '+stats.selected+
      ' 次，匹配 '+stats.matched+' 次，送达 '+stats.delivered+' 次（不含复读）' : '';
    const groups=(data.archiveGroups ?? []).map(g=>[g.key,g.label || scopeTitle(g.scope)]);
    const key=JSON.stringify([data.instanceId,groups]);
    const old=scope.value;
    const changed=key!==signature;
    if (changed) {
      clearListing();
      signature=key;
      const options=[['global','全局 · 手动导入'],...groups].map(([id,name])=>{
        const option=element('option',name);
        option.value=id;
        return option;
      });
      scope.replaceChildren(...options);
      scope.value=groups.some(([id])=>id===old) ? old : 'global';
    }
    // A label refresh must not rebuild the editor or discard a draft.
    const reload=!active || instanceId!==data.instanceId || old!==scope.value;
    instanceId=data.instanceId;
    active=true;
    if (reload) void load(true);
    else if (revision!==data.stickerRevision) status.textContent='图库有变化，可刷新查看。';
    revision=data.stickerRevision;
  };
}
