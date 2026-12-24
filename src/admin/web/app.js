const $ = id => document.getElementById(id);
const icons = {
  meter: 'M4 4v16h16M9 15v-3m5 3V6m5 9V9',
  pot: 'M2 10h20M4 11q0 10 5 10h6q5 0 5-10M5 7h14M10 4h4M2 14h2m16 0h2',
  log: 'M8 6h12M8 12h12M8 18h12M3 6h.5M3 12h.5M3 18h.5',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1.5-1 2M12 17h.01',
  activity: 'M2 12h4l4-9 4 18 3-9h5',
  eye: 'M2 12Q12-3 22 12Q12 27 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  inbox: 'M3 13l3-9h12l3 9v6H3zM3 13h5l2 3h4l2-3h5',
  chat: 'M4 16a7 7 0 0 1-1.5-4.6C2.5 6.8 6.6 3 12 3s9.5 3.8 9.5 8.4S17.4 20 12 20c-1.5 0-2.8-.3-4-.8L3 21zM8 11.5h.1m3.9 0h.1m3.9 0h.1',
  send: 'M21 3L3 10l8 3 3 8zM11 13 21 3',
  tune: 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2Q4 12 12 22Q20 12 12 2',
  right: 'M9 6l6 6-6 6', down: 'M5 9l7 7 7-7', close: 'M6 6l12 12M6 18 18 6',
  link: 'M10 14l4-4m-6 1-3 3a4 4 0 0 0 6 6l3-3m2-4 3-3a4 4 0 0 0-6-6l-3 3',
  copy: 'M8 8h13v13H8zM15 5V3H3v12h2',
  key: 'M11 14a5 5 0 1 1-2-2L18 3h3v4h-3v3h-3zM7 17h.1',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 6 0 0 1 16 0',
  users: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21a7 6 0 0 1 14 0M16 4a4 4 0 0 1 0 8m2 4q4 1 4 5',
  save: 'M4 3h13l4 4v14H3V3zM8 3v6h8V3M7 21v-7h10v7',
  plug: 'M8 3v5m8-5v5M4 8h16M6 8v4a6 6 0 0 0 12 0V8M12 18v4',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1.5 15h11L19 6M10 10v7m4-7v7',
  shield: 'M12 2l8 4v6q0 6-8 10-8-4-8-10V6zM8.5 12l2.5 2.5 5-5',
};
for (const node of document.querySelectorAll('[data-i]')) {
  node.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[node.dataset.i] + '"/></svg>';
}
for (let i = 0; i < 43; i++) {
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M-80 '+(122+i*2)+' C240 '+(248-i*2)+' 336 '+(208-i*6)+' 470 '+(86-i*2.4)+' S660 '+(30+i*6.2)+' 805 '+(157+i*2)+' S1080 '+(128-i*4)+' 1220 '+(20-i*4));
  path.setAttribute('stroke', '#6de6ba');
  path.setAttribute('opacity', .08 + i*.003);
  path.setAttribute('stroke-width', '.85');
  path.setAttribute('fill', 'none');
  $('waves').append(path);
}

let state, mode = 'forward', lastDisplay = '', busy = false;
let manual = false, peerList = '';
let timer, forwardUrl = '', fetching = false, requestNo = 0;
const connected = () => state && !['idle','error'].includes(state.phase);
const stamp = time => new Date(time).toLocaleTimeString('zh-CN',{ hour12:false });
function element(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}
function notice(text) {
  clearTimeout(timer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  timer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}
function changeMode(next) {
  if (!state) return;
  if (mode === 'forward' && $('url').value) forwardUrl = $('url').value;
  if (mode !== next) $('secret').value = $('token').value = '';
  mode = next;
  for (const button of $('modes').children) button.setAttribute('aria-pressed', button.dataset.mode === mode);
  const reverse = mode === 'reverse';
  $('url').value = reverse ? state.reverse : forwardUrl;
  $('url').readOnly = reverse;
  $('copy').hidden = !reverse;
  $('urlLabel').textContent = reverse ? '本机接收地址' : '协议端地址';
  $('optional').textContent = reverse ? '必填 · 与协议端设置一致' : '可选 · 仅本次连接使用';
  connectionView();
}

function connectionView() {
  const qq = mode === 'official';
  const online = qq && state.phase === 'online';
  const active = connected();
  $('fields').hidden = qq;
  $('fields').disabled = qq || active;
  $('official').disabled = $('official').hidden = !qq;
  $('source').textContent = qq ? 'QQ BOT' : 'ONEBOT 11';
  for (const button of $('modes').children) button.disabled = !!active;
  const saved = state.saved;
  const resumable = !!(saved.exists && saved.appId && !active && !manual);
  $('savedLogin').hidden = !saved.exists || state.phase === 'pairing';
  $('savedStatus').textContent = saved.warning ? '请检查本机登录记录' : saved.autoConnect
    ? '本机已加密保存 · 启动时自动登录' : '本机已加密保存 · 自动登录已暂停';
  $('saveWarning').textContent = saved.warning;
  $('saveWarning').hidden = !saved.warning;
  $('resume').hidden = !resumable;
  $('savedApp').textContent = 'AppID · ' + saved.appId;
  $('qrIntro').hidden = active || manual || resumable;
  $('credentials').hidden = active || !manual;
  $('authMethod').hidden = active;
  $('authMethod').textContent = manual ? '改用手机 QQ 扫码' : '使用 AppID 和 AppSecret';
  $('qqAccess').hidden = !online;
  $('qrPanel').hidden = !active || online;
  $('qrHelp').textContent = state.phase === 'retrying' ? '正在等待自动重连，可随时断开。'
    : state.phase === 'checking' ? '正在验证凭据并接入腾讯网关…'
    : state.qr ? '请使用手机 QQ 扫码，选择机器人并确认授权' : '正在获取腾讯授权二维码…';
  const canvas = $('qr');
  canvas.hidden = !state.qr;
  if (state.qr) {
    const size = state.qr.length * 5;
    canvas.height = canvas.width = size;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,size,size);
    ctx.fillStyle = '#111';
    state.qr.forEach((row,y) => row.forEach((v,x) => { if (v) ctx.fillRect(x*5,y*5,5,5); }));
  } else canvas.width = 0;
  if (online) showDialogues();
  $('save').hidden = qq;
  $('save').disabled = active;
  $('save').querySelector('span').textContent = '保存配置';
  $('connect').classList.toggle('stop',active);
  $('connect').querySelector('span').textContent = active ? (state.phase === 'pairing' ? '取消扫码' : '断开连接')
    : qq ? (manual ? '连接官方机器人' : resumable ? '免扫码连接' : '扫码连接') : mode === 'reverse' ? '开始监听' : '连接协议端';
  const showStatus = state.official === qq && state.phase !== 'idle';
  $('phase').textContent = showStatus ? { waiting:'等待接入', pairing:'等待扫码', connecting:'连接中',
    checking:'检查账号中', online:'账号在线', retrying:'等待重连', error:'连接失败' }[state.phase] : '未连接';
  document.querySelector('.hero').dataset.phase = showStatus ? state.phase : 'idle';
  const id = state.identity;
  $('detail').textContent = !showStatus ? (qq ? '等待绑定 QQ 官方机器人' : '等待接入 OneBot 11 协议端')
    : state.detail || (id ? id.name + ' · ' + id.id : state.phase === 'waiting' ? '请在协议端填写本机接收地址与令牌'
      : state.phase === 'pairing' ? '请在手机 QQ 确认授权' : '正在确认连接和账号状态…');
}
$('rebind').onclick = () => act('qq-bind');
$('forgetLogin').onclick = async () => {
  if (!confirm('确认断开 QQ 并删除本机保存的登录凭据？将保留白名单，下次需要重新授权。')) return;
  if (await act('qq-forget', {}, '已清除本机登录凭据')) {
    manual = false;
    $('appId').value = $('secret').value = '';
    connectionView();
  }
};
$('authMethod').onclick = () => {
  manual = !manual;
  $('secret').value = '';
  connectionView();
};
async function openImage(view, button) {
  button.disabled = true;
  try {
    const response = await fetch('/api/images/' + view.digest, {headers:{'X-Pot':'admin'}});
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
  } catch { notice('无法打开缓存图片。'); }
  finally { button.disabled = false; }
}
$('photoClose').onclick = () => $('photoPanel').close();

function control(text, handler, className='') {
  const b=element('button',text,className);
  b.type='button';
  b.onclick=handler;
  return b;
}

const scheduledTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function showScheduledTasks(){
  const {rows=[],warning}=state.scheduledTasks??{};
  const count=rows.filter(row=>row.due!==null).length;
  $('scheduleCount').textContent='待执行 '+count+' · 执行中 '+rows.filter(row=>row.status==='running').length;
  $('scheduleNote').textContent=warning||(!state.sending?'等待会话开启回复。':
    state.official?'QQ 主动推送可能受限。关闭回复会暂停任务，关闭读取会清除该会话的任务。':'这里只显示当前可回复会话的任务状态。');
  const status={waiting:'等待执行',running:'执行中',sent:'已发送',cancelled:'已停止',interrupted:'上次中断',failed:'执行失败'};
  $('scheduleRows').replaceChildren(...rows.map(row=>{
    const line=element('div','','drawItem');
    const detail=element('div','');
    const kind=row.kind==='reminder'?'提醒':'主 Agent';
    detail.append(element('b',kind+' #'+row.id+' · '+scopeTitle(row.group)));
    detail.append(element('small',(status[row.status]||'未成功 · '+row.status)+
      (row.due?' · 下次 '+scheduledTime.format(row.due):row.last?' · '+scheduledTime.format(row.last):'')));
    line.append(detail);
    return line;
  }));
}
function personalityBot(){
  return state?.phase==='online' && state.identity ? (state.official?'qq:':'ob11:')+state.identity.id : '';
}
function authorizePersonality(target,label){
  const bot=personalityBot();
  if(!bot || !confirm('确认允许 '+label+' 在此机器人的所有可回复会话中修改全局人设并重启服务？'))return false;
  return act('personality-grant',{bot,...target},'人格更新权限已保存');
}
$('personalityForm').onsubmit=async e=>{
  e.preventDefault();
  const userId=$('personalityUser').value.trim();
  if(!userId)return;
  if(await authorizePersonality({userId},userId))$('personalityUser').value='';
};
function showPersonalityAccess(){
  const access=state.personality;
  $('personalityAccess').hidden=!access;
  if(!access)return;
  const bot=personalityBot();
  const {accounts,available,warning}=access;
  $('personalityCount').textContent=accounts.length?'已授权 '+accounts.length+' 项':'无人授权';
  $('personalityHint').textContent=state.official
    ? '可在「实时消息 → 发言者」按成员授权，或填写当前机器人的用户 OpenID。请核对短 ID，昵称可能重复。'
    : '输入 OneBot 机器人收到的发送者 QQ 号。';
  $('personalityForm').hidden=!bot || !available || !!warning;
  $('personalityUser').placeholder=state.official?'用户 OpenID（非 QQ 号）':'发送者 QQ 号';
  $('personalityNote').textContent=warning||(!available?'当前系统不支持自动重启，更新已停用。':
    !bot?'连接机器人后可添加授权。':'更新模型将读取当前人设和请求。建议私聊发送，避免在群内公开人设。');
  $('personalityRows').replaceChildren(...accounts.map(a=>{
    const row=element('div','','drawItem');
    const info=element('div','');
    const member=state.members?.rows.find(m=>m.scope===a.scope && m.id===a.id);
    info.append(element('b',[member?.card||member?.username,a.id].filter(Boolean).join(' · ')));
    info.append(element('small',a.bot+' · '+(a.scope?scopeTitle(a.scope):'手动指定')));
    row.append(info,control('撤销',()=>act('personality-revoke',{grant:a.grant},'授权已撤销')));
    return row;
  }));
}
let drawSignature='';
$('comfyOffload').onclick=()=>act('comfy-release',{mode:'vram'});
$('comfyFree').onclick=()=>act('comfy-release',{mode:'all'});
function showComfyMemory(queues) {
  const memory=queues?.memory;
  $('comfyMemory').hidden=!memory;
  if(!memory)return;
  const {releasing,last}=memory;
  $('comfyOffload').disabled=$('comfyFree').disabled=releasing||queues.named.running||!!queues.named.waiting;
  const gib=n=>(n/2**30).toFixed(1)+' GiB';
  const note=$('comfyNote');
  if(releasing)note.textContent='正在向 ComfyUI 确认释放结果…';
  else if(!last)note.textContent='切换模型时自动释放缓存。手动操作会影响本机 ComfyUI 的共享缓存。';
  else if(last.status==='busy')note.textContent='ComfyUI 队列有任务，请在空闲时重试。';
  else if(last.status==='failed')note.textContent='释放未确认，请检查 ComfyUI 和 /free 的 wait 支持。';
  else note.textContent=stamp(last.time)+' · '+(last.mode==='all'?'已清理缓存':'已卸载到内存')+
    ' · 可用显存 '+gib(last.vramBefore)+' → '+gib(last.vramFree)+' · 当时可用内存 '+gib(last.ramFree)+
    (last.rssReleased==null?'':' · 进程释放 '+Math.round(last.rssReleased/2**20)+' MiB');
}
function showDrawTokens() {
  const {rows=[],warning}=state.drawTokens??{};
  const queues=state.drawings;
  showComfyMemory(queues);
  if(queues){
    const line=(name,q)=>name+' '+(q.running?'绘制中':'空闲')+' · 等待 '+q.waiting+'/'+queues.maxWaiting;
    $('drawQueues').textContent=queues.configured
      ? (queues.codex?line('普通 · GPT Image',queues.regular):'普通未配置')+' ｜ '+line('指定模型',queues.named)+' · '+queues.endpoints.join('、')
      : '尚未配置绘图服务，可先登记授权。';
  }
  const signature=JSON.stringify([rows,warning]);
  if(signature===drawSignature)return;
  drawSignature=signature;
  $('drawCount').textContent='未绑定 '+rows.filter(r=>!r.bound&&!r.revoked).length+
    ' · 已绑定 '+rows.filter(r=>r.bound&&!r.revoked).length;
  $('drawNote').textContent=warning||'同一机器人的同一 OpenID 跨会话共用授权。停用后不能重新绑定。';
  $('drawRows').replaceChildren(...rows.map(r=>{
    const row=element('div','','drawItem');
    const info=element('div','');
    const status=r.revoked?'已停用':r.bound?'已绑定':'未绑定';
    info.append(element('b',status+' · '+r.fingerprint));
    if (r.userId) info.append(element('small','用户 '+r.userId));
    info.append(element('small',prettyDate(r.revoked||r.bound||r.created)));
    row.append(info);
    if (!r.revoked) row.append(control('停用',()=>{
      if(confirm('永久停用此 Token？已绑定的用户将失去指定模型权限。'))
        act('draw-token-revoke',{id:r.id},'Token 已停用');
    }));
    return row;
  }));
}
$('drawForm').onsubmit=async e=>{
  e.preventDefault();
  if(busy||!state)return;
  const token=$('drawToken').value.trim();
  if(!token||/\s/u.test(token))return notice('Token 不能为空或包含空白字符。');
  $('drawToken').value='';
  await act('draw-token-add',{token},'已录入绘图 Token');
};
// Resolve presentation labels locally. Usage files and profile keys stay stable
// when a group changes its name. Do not substitute inside user or bot content.
let scopeNames = new Map();
function peerTitle(d) {
  const suffix = ' …'+d.id.slice(-7);
  if (!d.name) return (d.kind==='group' ? '群聊' : '私聊')+suffix;
  const duplicate = state.dialogues.some(row=>row.key!==d.key && row.name===d.name);
  return d.name + (duplicate ? suffix : '');
}
const scopeTitle = scope => scopeNames.get(scope) ?? scope;
const labelText = text => text.replace(/\b[a-f0-9]{12}\b/g, scopeTitle);
function showDialogues() {
  const q=state.profileRefresh;
  $('profileQueue').textContent=q ? ('画像每 '+q.hours+' 小时增量刷新 · 今日调用 '+q.calls+' / '+q.limit+
    (q.warning?' · '+q.warning:'')) : '';
  const rows=state.dialogues ?? [];
  const pending=state.peers.filter(p=>!rows.some(d=>d.kind===p.kind && d.id===p.id));
  const signature=JSON.stringify([rows,pending,state.allowSend,state.modelReady]);
  if(peerList===signature)return;
  peerList=signature;
  function updatePeer(d,read,reply) {
    if(read && !d.read && !confirm('允许处理此会话的新消息并建立独立画像？原话会保存在本机，消息、图片和画像增量可能发送给模型服务并计费。'+(reply?'将同时开启真实回复。':'')))return;
    if(read && d.read && reply && !d.reply && !confirm('确认向此会话发送真实自动回复？'))return;
    act('qq-mode',{appId:state.qq.appId,id:d.id,kind:d.kind,read,reply},'已保存会话权限');
  }
  const list=rows.map(d=>{
    const box=element('div','','dialogue');
    const head=element('div','','dialogueHead');
    const title=element('b',peerTitle(d));
    title.title=d.id+' · '+d.scope;
    head.append(title,element('small',d.kind==='group'?'群聊':'私聊'));
    const choices=element('div','','dialogueChoices');
    const toggle=(label,checked,handler)=>{
      const b=control(label,handler,'toggle');
      b.setAttribute('role','switch');
      b.setAttribute('aria-checked',String(checked));
      b.setAttribute('aria-label',peerTitle(d)+' '+label);
      return b;
    };
    const read=toggle('允许读取',d.read,()=>updatePeer(d,!d.read,d.requestedReply));
    const reply=toggle('允许回复',d.requestedReply,()=>updatePeer(d,d.read,!d.requestedReply));
    reply.disabled=!d.read || (!state.allowSend && !d.requestedReply);
    choices.append(read,reply);
    box.append(head,choices);
    if(!d.read || d.requestedReply!==d.reply)box.append(element('p',d.read?'发送未授权或模型未就绪，当前只读。':'已停止读取和回复。','hint'));
    return box;
  });
  $('dialogues').replaceChildren(...(list.length ? list : [element('p','尚无会话，先向机器人发送消息。','hint')]));
  $('peers').replaceChildren(...pending.map(d=>control('＋ 接入并只读 · '+peerTitle(d),()=>updatePeer(d,true,false))));
}
let selectedProfile;
const prettyDate=ms=>ms?new Date(ms).toLocaleString('zh-CN',{hour12:false}):'尚未发布';
async function openProfile(group,key){
  const payload={group,key};
  try {
    const res=await fetch('/api/profile-read',{method:'POST',headers:{'X-Pot':'admin','Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)});
    const data=await res.json();
    if(!res.ok)throw new Error(data.error);
    selectedProfile=payload;
    $('memberTitle').textContent=scopeTitle(group.slice(0,12))+' · '+data.name+' · 画像 v'+data.revision;
    $('memberInfo').textContent='上次 '+prettyDate(data.last)+' · 下次 '+prettyDate(data.due)+
      ' · 近期话题仅在相关时参考，有效期 '+state.profileRefresh.recentDays+' 天'+
      ' · 待处理 '+data.pending+' 条'+(data.running?' · 刷新中':data.requested.length?' · 已申请刷新':'')+
      (data.error?' · '+data.error:'')+(data.gap?' · 有原话已过期':'')+(data.dirty?' · 文件待重建':'');
    $('memberMD').textContent=data.markdown?.replace(/^会话 ([a-f0-9]{12}) · /m,
      (_,scope)=>'会话 '+scopeTitle(scope)+' · ')||'首次刷新后生成 Markdown 画像。';
    $('facts').replaceChildren(...data.facts.map(f=>{
      const row=element('div','','fact');
      const submit=async text=>{
        if(await act('profile-edit',{...payload,revision:data.revision,ref:f.ref,text},'修订已保存'))await openProfile(group,key);
      };
      row.append(element('b',(f.kind==='activity'?'近期话题':'长期特征')+' · '+f.ref+' · '+f.topic),element('p',f.text),
        ...f.evidence.map(e=>element('p',prettyDate(e.at)+' · '+e.excerpt,'hint')),
        control('纠正',()=>{const v=prompt('修正本条内容（最多 80 字）',f.text)?.trim();if(v&&v!==f.text)submit(v);}),
        control('撤销条目',()=>{if(confirm('立即移除这条画像信息及其历史版本？'))submit(undefined);}));
      return row;
    }));
    $('refreshProfile').disabled=!data.pending||data.running;
    $('refreshProfile').onclick=async()=>{
      if(await act('profile-refresh',payload,'已申请刷新，任务在后台执行'))await openProfile(group,key);
    };
    $('reloadProfile').onclick=()=>openProfile(group,key);
    $('deleteProfile').onclick=async()=>{
      if(confirm('删除此会话内该成员的画像、证据和待处理发言？此操作无法撤销。')&&
        await act('profile-delete',{...payload,revision:data.revision},'已删除'))$('memberPanel').close();
    };
    if(!$('memberPanel').open)$('memberPanel').showModal();
  } catch(e){ notice(e.message||'读取画像失败'); }
}
$('memberClose').onclick=()=>$('memberPanel').close();
$('memberPanel').onclose=()=>{selectedProfile=undefined;$('memberMD').textContent='';$('facts').replaceChildren();};
function showMembers() {
  const rows = state.members?.rows ?? [];
  const warning = state.members?.warning;
  $('members').hidden = !state.official || (!rows.length && !warning);
  const named = rows.filter(r => r.card || r.username).length;
  $('memberStatus').textContent = '发言者 · ' + rows.length + ' 人 · 已知名称 ' + named + ' 人';
  $('memberHint').textContent = warning || '按会话单独统计。名称来自 QQ 消息，缺少资料时使用短 ID。';
  if (!$('members').open) return;
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const title of ['会话','群名片 / 昵称','画像','成员短 ID','人格更新','角色','头像字段','发言数','历史名称']) {
    header.append(element('th',title));
  }
  const body = table.createTBody();
  const role = { owner:'群主',admin:'管理员',member:'成员' };
  for (const r of rows) {
    const tr = body.insertRow();
    tr.insertCell().textContent=scopeTitle(r.scope);
    tr.insertCell().textContent=[r.card,r.username].filter(Boolean).join(' / ')||'—';
    const d=state.dialogues?.find(x=>x.scope===r.scope);
    const profile=d?.profiles.find(x=>x.id===r.id);
    const cell=tr.insertCell();
    if(profile)cell.append(control('v'+profile.revision+' · '+(profile.running?'刷新中':profile.pending+' 条待处理'),
      ()=>openProfile(d.key,profile.key)));
    else cell.textContent='—';
    tr.insertCell().textContent=r.id;
    const access=tr.insertCell();
    const grant=state.personality?.accounts.find(a=>a.scope===r.scope && a.id===r.id);
    if(grant)access.append(control('撤销',()=>act('personality-revoke',{grant:grant.grant},'授权已撤销')));
    else if(d?.read && personalityBot() && state.personality?.available && !state.personality.warning)
      access.append(control('授权',()=>authorizePersonality({group:d.key,id:r.id},
        [scopeTitle(r.scope),r.card||r.username,r.id].filter(Boolean).join(' · '))));
    else access.textContent='—';
    for (const v of [role[r.role],r.avatar?'有':null,r.count,r.aliases.join('、')]) tr.insertCell().textContent=v||'—';
  }
  $('memberTable').replaceChildren(table);
}
$('members').ontoggle = () => { if (state) showMembers(); };

function renderTranscript(nested) {
  const details = element('details','','transcript');
  const roots = nested.rows.filter(r=>!r.path.includes('.')).length;
  const quotes = nested.rows.filter(r=>r.kind==='quote').length;
  details.append(element('summary', '外层 ' + roots + ' 条 · 共 ' + nested.rows.length + ' 项 · 引用 ' +
    quotes + ' · 附件 ' + nested.attachments.length + (nested.clipped ? ' · 已截断' : '')));
  const body = element('div','','transcriptList');
  const labels = {message:'',quote:'引用',forward:'合并转发'};
  for (const m of nested.rows) {
    const row = element('div','','transcriptRow');
    const tags = nested.attachments.filter(a=>a.path===m.path).map(a=>
      a.kind === 'image/gif' ? '动图' : a.kind.startsWith('image') ? '图片' : '附件');
    row.append(element('b',[m.path,labels[m.kind],m.sender,...tags].filter(Boolean).join(' · ')),
      element('div',m.text));
    let block = row;
    for (let depth=1;depth<Math.min(m.path.split('.').length,6);depth++) {
      const parent=element('div','','transcriptIndent');
      parent.append(block);
      block=parent;
    }
    body.append(block);
  }
  details.append(body);
  return details;
}
function display() {
  showMembers();
  const rows = state.entries.live;
  const a = state.aggregation;
  $('aggregation').textContent = '普通群聊静默 ' + a.windowMs / 1000 + ' 秒或满 ' + a.maxBatch + ' 条提交，最长等 ' + a.maxWaitMs / 1000 +
    ' 秒。门控和主回复各有独立上下文。' + (state.scheduling ?
      '最多同时处理 ' + state.scheduling.parallelGroups + ' 个会话，普通批次等待超过 ' + state.scheduling.maxBatchAgeMs / 1000 + ' 秒只保留上下文。' : '');
  for (const task of state.background??[]) {
    const w=task.web;
    const pages=w?.candidates?'（已尝试 '+w.attempted+'/'+w.candidates+'，已读 '+w.pages+' 页）':'';
    $('aggregation').textContent+='　'+labelText(task.group)+' · '+task.name+' · '+task.stage+pages;
  }
  $('profile').textContent = state.modelReady ? state.model : '模型未就绪';
  $('profile').title = state.profile==='pi' ? 'Pi · '+state.provider+' / '+state.model : state.model;
  const web=state.webSearch;
  $('searchStats').hidden=!web;
  if (web) $('searchStats').textContent=('fetches' in web
    ? 'WebFetch · '+(state.agentModels?.web?.model??state.model)+' · 委托 '+web.calls+' · 搜索 '+web.searches+' · 读取 '+web.fetches
    : '联网搜索 · DeepSeek · 本次请求 '+web.calls)+
    ' · 有结果 '+web.found+' · 无结果 '+web.empty+' · 失败 '+web.failed+' · 已拦截 '+web.blocked+
    ('partial' in web?' · 部分成功 '+web.partial+' · 已取消 '+web.cancelled:'');
  const images = state.official && state.images;
  $('imageStats').hidden = !images;
  const vision=state.agentModels?.vision;
  if (images) $('imageStats').textContent = '原图识别 · '+(vision?(vision.images?vision.model:'已暂停'):'DeepSeek Flash')+' · 缓存 ' + images.files +
    ' 张（' + (images.bytes/1048576).toFixed(1) + ' MiB） · 本次识别 ' + images.recognized +
    ' · 复用 ' + images.reused + ' · 失败 ' + images.failed + ' · 补查 ' + images.detailCalls + ' · 补查复用 ' + images.detailHits + ' · 补查失败 ' + images.detailFailures + (images.warning ? ' · ' + images.warning : '');
  if (images?.contexts) {
    const count = images.contexts.reduce((sum, context) => sum + context.records, 0);
    $('imageStats').textContent += ' · 识别上下文 ' + images.contexts.length + ' 个 / ' + count + ' 条摘记';
  }
  const key = JSON.stringify([rows,...scopeNames]);
  if (key === lastDisplay) return;
  lastDisplay = key;
  $('empty').hidden = !!rows.length;
  $('messages').hidden = !rows.length;
  const openChecks = new Set([...$('messages').querySelectorAll('[data-check][open]')].map(el=>el.dataset.check));
  $('messages').replaceChildren(...rows.map(e => {
    if (e.search) {
      const panel=element('details','','transcript imageCheck');
      panel.dataset.check=String(e.time)+'-web';
      panel.open=openChecks.has(panel.dataset.check);
      panel.append(element('summary',labelText(e.text)));
      const body=element('div','','transcriptList');
      if (e.search.query) body.append(element('div',e.search.query,'transcriptRow'));
      for(const hit of e.search.links) {
        const url=new URL(hit.url);
        if (!['https:','http:'].includes(url.protocol)) continue;
        const row=element('div','','transcriptRow');
        const a=element('a',hit.title);
        a.href=url.href;
        a.target='_blank';
        a.rel='noopener noreferrer';
        row.append(element('b',[url.hostname,hit.date].filter(Boolean).join(' · ')),element('br',''),a);
        body.append(row);
      }
      panel.append(body);
      return panel;
    }
    if (e.check) {
      const panel=element('details','','transcript imageCheck');
      panel.dataset.check=String(e.time);
      panel.open=openChecks.has(panel.dataset.check);
      panel.append(element('summary',labelText(e.text)));
      const body=element('div','','transcriptList');
      const statuses={candidate:'候选',observed:'可见证据',unknown:'依据不足',ambiguous:'需要澄清',
        missing:'缺失',unavailable:'不可用'};
      for(const item of e.check.status==='album'?e.check.items:[e.check]) {
        const row=element('div','','transcriptRow');
        row.append(element('b',[item.index && '图 '+item.index,item.path && '路径 '+item.path,
          statuses[item.status],item.label].filter(Boolean).join(' · ')),element('div',item.basis));
        body.append(row);
      }
      panel.append(body);
      return panel;
    }
    if (!['user','bot'].includes(e.type)) return element('p', labelText(e.text), e.type);
    const div = element('div','','message '+e.type);
    div.append(element('span',labelText(e.label)+' · '+ stamp(e.time)),element('p',e.text));
    if (e.nested) div.append(renderTranscript(e.nested));
    for (const view of e.images ?? []) {
      const block = element('div','','imageResult');
      const type = view.frames > 1 ? '动图 · ' + view.frames + ' 帧 · ' +
        (view.samples > 1 ? '原图及 ' + (view.samples - 1) + ' 张采样帧' : '仅静态画面') : '图片识别';
      block.append(element('small',[view.path,type,view.reused?'缓存复用':''].filter(Boolean).join(' · ')));
      block.append(element('div',view.summary));
      if (view.digest) {
        const button = element('button','查看原图');
        button.onclick = () => openImage(view,button);
        block.append(button);
      }
      div.append(block);
    }
    return div;
  }));
  $('messages').scrollTop = $('messages').scrollHeight;
}
const number = new Intl.NumberFormat('zh-CN');
const percent = new Intl.NumberFormat('zh-CN', { style:'percent', maximumFractionDigits:1 });
const ranges = { today:'今日合计', session:'本次运行', all:'累计用量' };
const roles = { personality:'人格更新',mention:'@ 关联抽取',web:'WebFetch',draw:'普通绘图',mainCompact:'主回复压缩', detail:'原图补查', compact:'门控压缩', vision:'原图识别', interest:'兴趣', main:'主回复', rag:'检索', memory:'记忆' };
let range='today';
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
  for (const title of titles) head.append(element('th',title));
  const body = table.createTBody();
  for (const row of rows) {
    const data = parts(row);
    const tr = body.insertRow();
    if (recent) tr.insertCell().textContent = stamp(row.time);
    const name = tr.insertCell();
    const label=row.role==='main' ? ({chat:'主回复',accepted:'主回复 · 绘图接单',finished:'主回复 · 成图配文',full:'主回复 · 队满说明'}[row.task]??'主回复 · 未细分') : roles[row.role];
    name.append(element('b', row.gateGroup ? (row.role === 'interest' ? '仅门控' : label) + ' · ' + scopeTitle(row.gateGroup) : label), element('small',row.provider + ' / ' + row.model));
    if(recent && row.routing)name.append(element('small',row.routing==='first'?'本次运行首次使用该标识':'沿用会话标识'));
    if (recent && row.failed) name.append(element('small','失败','error'));
    if (row.retries) name.append(element('small',recent?'重试':'含重试 '+row.retries+' 次'));
    const values = [recent ? row.durationMs + ' ms' : number.format(row.calls), data.uncached, data.cacheRead,
      data.cacheWrite, row.calls > row.missing ? number.format(row.unclassified) : '—',
      data.outputTokens, data.totalTokens, data.hitRate];
    for (const value of values) tr.insertCell().textContent = value;
  }
  container.replaceChildren(table);
}
function showGateContexts() {
  const rows = [...(state.gateContexts??[]),...(state.mainContexts??[]).map(r=>({...r,main:true})),
    ...(state.mentionContexts??[]).map(r=>({...r,mention:true}))];
  $('gateUsage').hidden = !rows.length;
  if (!rows.length) return;
  $('gateLimit').textContent = '门控 ' + number.format(state.gateContextTokens) + ' · 主回复 ' + number.format(state.mainContextTokens) + ' · @ 关联抽取 ' + number.format(state.mentionContextTokens??256000) + ' Token，分别在约 90% 时压缩';
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const title of ['会话','启动后恢复条数','当前保留条数','上次提交条数','上次输入 Token','摘要覆盖条数','压缩次数','其中模型压缩','超长批次截短']) head.append(element('th',title));
  const body = table.createTBody();
  const observed = new Set(state.observations.map(o => o.label));
  for (const r of rows) {
    const tr = body.insertRow();
    const mode = r.mention?'@ 关联抽取':r.main?'主回复':observed.has(r.label)?'门控（只读）':'门控';
    for (const value of [mode + ' · ' + scopeTitle(r.label), number.format(r.restored??0), number.format(r.retained),number.format(r.messages),
      r.inputTokens == null ? '—' : number.format(r.inputTokens), number.format(r.summarized),number.format(r.compactions),
      number.format(r.refined),number.format(r.clippedBatches)]) {
      tr.insertCell().textContent = value;
    }
  }
  $('gateTable').replaceChildren(table);
}

function showUsage() {
  if (!state?.usage) return;
  const usage = state.usage;
  const totals = usage[range];
  $('periodLabel').textContent = ranges[range];
  const values=parts(totals);
  values.hitRate=parts(totals.chat).hitRate;
  for (const [key,value] of Object.entries(values)) $(key).textContent = value;
  if (!$('usage').open) return;
  const ratio=r=>r.hitRate==null?'暂无样本':(r.hitRate*100).toFixed(2)+'%（'+number.format(r.calls)+' 次）';
  $('cacheBreakdown').textContent=[['门控','interest'],['主回复','main'],['绘图接单与配文','drawingText'],
    ['原图识别','vision'],['原图补查','detail'],['普通绘图','draw'],['画像与记忆','memory'],['检索','rag'],['@ 关联抽取','mention'],['人格更新','personality'],
    ['门控压缩','compact'],['主回复压缩','mainCompact'],['WebFetch','web']].map(([name,key])=>name+' '+ratio(totals[key]))
    .concat('全部角色 '+ratio(totals)).join(' · ');
  showGateContexts();
  for (const b of $('period').children) b.setAttribute('aria-pressed',b.dataset.range === range);
  $('calls').textContent = '模型调用 ' + number.format(totals.calls) + ' 次 · 输入合计 ' +
    (totals.calls && totals.calls === totals.missing ? '—' : number.format(totals.inputTokens)) +
    (totals.retries ? ' · 含重试 ' + number.format(totals.retries) + ' 次' : '') +
    (totals.failed ? ' · 失败 ' + totals.failed + ' 次' : '');
  const warnings = [usage.warning, totals.missing ? totals.missing + ' 次调用未返回用量，未计入 Token 总数。' : '',
    totals.unclassified ? '有 ' + number.format(totals.unclassified) + ' 个输入 Token 未拆分缓存。' : ''].filter(Boolean);
  if (state.contextWarning) warnings.push(state.contextWarning);
  $('usageWarning').hidden = !warnings.length;
  $('usageWarning').textContent = warnings.join(' ');
  if (totals.rows.length) usageTable($('roleUsage'), totals.rows, false);
  else $('roleUsage').replaceChildren(element('p','所选时段暂无模型调用。','note'));
  $('latestUsage').hidden = usage.recent.length === 0;
  if (usage.recent.length) usageTable($('usageEvents'), usage.recent, true);
}
$('usage').ontoggle = showUsage;
for (const b of $('period').children) b.onclick = () => { range = b.dataset.range; showUsage(); };
function update(data, init) {
  state = data;
  $('piOpen').hidden=!data.piWeb;
  scopeNames = new Map(data.dialogues.map(d=>[d.scope,peerTitle(d)]));
  showScheduledTasks();
  showPersonalityAccess();
  showDrawTokens();
  showUsage();
  if (init) {
    forwardUrl = data.config.url;
    $('groups').value = data.config.groups.join(', ');
    $('friends').value = data.config.friends.join(', ');
    $('appId').value = data.qq.appId;
    changeMode(data.official || (!connected() && location.hash === '#qq') ? 'official' : data.config.mode);
    $('address').textContent = location.host;
  }
  if (connected() && mode !== (data.official ? 'official' : data.config.mode)) changeMode(data.official ? 'official' : data.config.mode);
  connectionView();
  $('sendMode').querySelector('span').textContent = data.sending ? (data.privateOnly ? '仅私聊回复' : '白名单真实收发')
    : data.monitoring ? '仅门控 · 不回复' : '仅接收';
  $('observation').hidden = !data.official || !data.identity || !data.observations.length;
  if(selectedProfile && !data.dialogues.some(d=>d.key===selectedProfile.group && d.read))$('memberPanel').close();
  if(data.managed) $('sendMode').querySelector('span').textContent=
    '读取 '+data.dialogues.filter(d=>d.read).length+' · 回复 '+data.dialogues.filter(d=>d.reply).length;
  $('gateStats').replaceChildren(...data.observations.map((o, i) => {
    const rows = data.usage.session.rows.filter(r => r.gateGroup === o.label);
    const tokens = rows.length && rows.every(r => r.calls === r.missing) ? '—' :
      number.format(rows.reduce((sum,r) => sum+r.totalTokens,0));
    const scope = {all:'全部消息', only_mention:'仅收 @', mention_and_context:'@ 和上下文',
      restricted:'腾讯未开放范围查询', unknown:'接收范围未知'}[o.scope];
    const peer=data.dialogues.find(d=>d.scope===o.label);
    return element('p', scopeTitle(o.label) + ' · ' + (peer?.kind==='friend'?'只读':scope) +
      ' · 本次 ' + o.messages + ' 条 · 通过 ' + o.passed + ' 批 · 跳过 ' + o.skipped + ' 批 · ' + tokens + ' Token', 'hint');
  }));
  const direct = data.proxy === 'direct';
  $('proxy').textContent = direct ? 'QQ 直连' : 'QQ 代理';
  $('netMode').textContent = direct ? '直连 · 忽略 WSL 环境代理' : '指定代理 · ' + data.proxy;
  for (const k of ['received','replies','sent']) $(k).textContent = data.counts[k];
  $('auto').hidden = data.managed || !(data.allowSend && data.identity);
  $('auto').textContent = data.sending ? '停止自动回复' : '开启自动回复';
  $('liveHint').textContent = data.sending ? (data.privateOnly ? '仅回复白名单内的私聊。' : '只向自动回复群和白名单私聊回发。')
    : data.monitoring ? '仅门控群正在测试，自动回复已关闭。' : data.modelReady ? '仅接收，不调用模型。' : '仅接收，请检查模型开关、密钥和余额。';
  if(data.managed)$('liveHint').textContent=data.modelReady?'读取与回复按会话独立控制。只读会话仍更新画像。':
    data.profile==='pi'?'模型未就绪。请在 Pi 中登录并选择模型，再运行 ./start.sh restart。':'模型未就绪，自动回复已暂停。';
  $('logs').replaceChildren(...data.entries.log.toReversed().map(e => {
    const p = element('p','');
    p.append(element('code',stamp(e.time)),element('span',labelText(e.text)));
    return p;
  }));
  if (!data.entries.log.length) $('logs').append(element('p','暂无日志'));
  display();
}
function health(up) {
  const el = $('health');
  el.classList.toggle('down', !up);
  el.lastChild.textContent = up ? '本地服务正常' : '服务离线';
}
async function request(action, body) {
  const n = ++requestNo;
  const options = {headers:{'X-Pot':'admin'}, signal:AbortSignal.timeout(10000)};
  if (body) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  } else if (state) options.headers['X-Pot-Version'] = String(state.version);
  let response;
  try { response = await fetch('/api/'+action,options); }
  catch {
    health(false);
    if (n === requestNo) {
      $('phase').textContent = '服务离线';
      $('detail').textContent = '请检查本地管理服务。';
      if (state) state.version = -1;
    }
    throw new Error('无法连接本地服务。');
  }
  if (n !== requestNo) return;
  health(true);
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '操作失败');
  update(data, !state);
}
async function poll() {
  if (busy || fetching || document.hidden) return;
  fetching = true;
  try { await request('state'); } catch {} finally { fetching = false; }
}
async function act(action, body = {}, success) {
  if (busy || !state) return false;
  busy = true;
  try {
    await request(action,body);
    if (success) notice(success);
    return true;
  } catch (err) { notice(err.message); return false; }
  finally { busy = false; }
}
function parseIds(value) { return value.trim().split(/[,，\s]+/).filter(Boolean); }
function settings() {
  return { mode, url:mode === 'reverse' ? forwardUrl : $('url').value.trim(),
    token:$('token').value, groups:parseIds($('groups').value), friends:parseIds($('friends').value) };
}
$('connection').onsubmit = async e => {
  e.preventDefault();
  if (connected()) {
    manual = false;
    return act('disconnect');
  }
  if (mode === 'official') {
    if (!manual && state.saved.appId && state.saved.exists) return act('qq-resume');
    const credentials = { appId: $('appId').value.trim(), appSecret: $('secret').value.trim() };
    if (manual && (!credentials.appId || !credentials.appSecret)) return notice('请填写 AppID 和 AppSecret。');
    $('secret').value = '';
    if (await act(manual ? 'qq-connect' : 'qq-bind', manual ? credentials : {})) {
      manual = false;
      setTimeout(poll,400);
    }
    return;
  }
  if (await act('connect',settings())) {
    $('token').type = 'password';
    $('token').value = '';
    setTimeout(poll,200);
  }
};
$('save').onclick = () => act('save',settings(),'配置已保存，令牌仅用于连接');
for (const b of $('modes').children) b.onclick = () => changeMode(b.dataset.mode);
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(state.reverse); notice('已复制地址'); }
  catch { $('url').select(); notice('请复制选中的地址'); }
};
$('reveal').onclick = () => { $('token').type = $('token').type === 'password' ? 'text' : 'password'; };
$('clear').onclick = () => act('clear',{channel:'live'});
$('clearLog').onclick = () => act('clear',{channel:'log'});
$('auto').onclick = () => {
  const scope = state.privateOnly ? '白名单内的私聊' : '自动回复群和白名单私聊';
  if (state.sending || confirm('将' + scope + '的新消息、显示名及相关上下文发给 ' + state.model + ' 并自动回复？模型调用可能计费。' + (state.official && state.images ? '启用的视觉模型也会收到原图。' : ''))) {
    act('send-mode',{enabled:!state.sending});
  }
};
for (const [id,target,title] of [['help','guide','接入指南'],['log','history','运行日志'],['network','net','QQ 网络设置']]) {
  $(id).onclick = () => {
    if (target === 'net') {
      if (!state) return;
      selectNetwork(state.proxy === 'direct');
      $('proxyUrl').value = state.proxy === 'direct' ? '' : state.proxy;
      $('netResult').textContent = '测试使用已保存的设置，不带账号凭据。';
    }
    for (const section of ['guide','history','net']) $(section).hidden = section !== target;
    $('panelTitle').textContent = title;
    $('panel').showModal();
  };
}
function selectNetwork(direct) {
  $('direct').setAttribute('aria-pressed', direct);
  $('proxied').setAttribute('aria-pressed', !direct);
  $('proxyField').hidden = direct;
}
$('direct').onclick = () => selectNetwork(true);
$('proxied').onclick = () => selectNetwork(false);
$('netSave').onclick = async () => {
  const proxy = $('proxyField').hidden ? 'direct' : $('proxyUrl').value.trim();
  $('netResult').textContent = await act('network', { proxy }) ? '网络设置已保存。' : '保存失败，请检查代理地址。';
};
$('close').onclick = () => $('panel').close();
$('probe').onclick = async () => {
  $('probe').disabled = true;
  $('netResult').textContent = '检测中…';
  const ok = await act('probe');
  $('netResult').textContent = ok ? state.entries.log.at(-1)?.text : '无法连接腾讯网关，请检查 QQ 网络配置。';
  $('probe').disabled = false;
};
// Login takes place on the separate loopback origin owned by Pi. Only pass
// the session ticket to this frame, and accept a restart from this frame alone.
let piSession,piOpening=0;
const piFrame=$('piFrame'),piPanel=$('piPanel');
async function piRequest(path,body,keepalive=false){
  const response=await fetch('/api/'+path,{method:'POST',keepalive,signal:AbortSignal.timeout(18000),
    headers:{'X-Pot':'admin','Content-Type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();
  if(!response.ok)throw new Error(data.error||'Pi 服务不可用。');
  return data;
}
function closePi(){
  piOpening++;
  if(piSession)void piRequest('pi-session-close',{ticket:piSession.ticket},true).catch(()=>{});
  piSession=undefined;
  piFrame.hidden=true;
  piFrame.removeAttribute('src');
}
piPanel.onclose=closePi;
window.addEventListener('pagehide',closePi);
$('piClose').onclick=()=>piPanel.close();
$('piOpen').onclick=async()=>{
  const n=++piOpening;
  $('piLoading').hidden=false;
  $('piLoading').textContent='正在读取 Pi 提供商和登录状态…';
  piPanel.showModal();
  try{
    const {ticket,port}=await piRequest('pi-session',{});
    if(n!==piOpening || !piPanel.open){
      void piRequest('pi-session-close',{ticket}).catch(()=>{});
      return;
    }
    piSession={ticket,origin:'http://127.0.0.1:'+port};
    piFrame.src=piSession.origin+'/';
  }catch(e){if(n===piOpening)$('piLoading').textContent=e.message;}
};
piFrame.onload=()=>{
  if(!piSession || !piFrame.hasAttribute('src'))return;
  piFrame.contentWindow.postMessage({type:'pi-open',ticket:piSession.ticket,current:{
    provider:state.provider,model:state.model,ready:state.modelReady,agents:state.agentModels}},piSession.origin);
};
window.addEventListener('message',async event=>{
  if(!piSession || event.origin!==piSession.origin || event.source!==piFrame.contentWindow)return;
  if(event.data==='pi-ready'){
    $('piLoading').hidden=true;
    piFrame.hidden=false;
    return;
  }
  if(event.data!=='pi-apply' || busy)return;
  busy=true;
  $('piLoading').textContent='Pi 配置已更新，正在重启 Pot…';
  $('piLoading').hidden=false;
  piFrame.hidden=true;
  try{
    const {instanceId}=await piRequest('restart',{});
    piSession=undefined;
    for(let i=0;i<100;i++){
      await new Promise(resolve=>setTimeout(resolve,350));
      const status=await fetch('/api/health',{headers:{'X-Pot':'admin'},signal:AbortSignal.timeout(2000)})
        .then(r=>r.ok?r.json():null).catch(()=>null);
      if(status?.instanceId && status.instanceId!==instanceId){location.reload();return;}
    }
    throw new Error('等待重启超时。请检查启动终端。');
  }catch(e){$('piLoading').textContent=e.message;}
  finally{busy=false;}
});
document.addEventListener('visibilitychange',poll);
setInterval(poll,2000);
poll();
