import { adminFetch } from './access.js';
import { $ } from './dom.js';
import { requestRestart, waitForRestart } from './reboot.js';

export function piNetworkPanel({ act }) {
  const form = $('piNetwork'), url = $('piProxyUrl');
  const buttons = { inherit: $('piInherit'), direct: $('piDirect'), proxy: $('piProxy') };
  const help = {
    inherit: '优先沿用启动环境的代理，其次使用 Pi 自身设置。QQ 网络单独配置。',
    direct: 'Pi 忽略环境和自身的代理设置，直接联网。QQ 网络不变。',
    proxy: '使用 HTTP 或 HTTPS 代理，本机地址直连。请勿填写账号、密码或路径。',
  };
  let latest, previous, mode, bridges, saving = false;
  const value = () => mode === 'proxy' ? url.value.trim() : mode;
  const label = proxy => proxy === null ? '配置无效' : proxy === 'inherit' ? '继承设置'
    : proxy === 'direct' ? '直连' : '指定代理';
  function update() {
    const dirty = value() !== previous;
    const pending = latest.saved !== latest.active;
    const stale = previous !== latest.saved;
    $('piNetSave').disabled = saving || !dirty || stale;
    $('piNetReset').hidden = !dirty && !stale;
    $('piNetRestart').hidden = dirty || stale || !pending;
    $('piNetStatus').textContent = pending ? '待重启' : label(latest.active);
    $('piNetResult').textContent = stale ? '设置已在其他页面更改，请还原后再编辑。'
      : latest.saved === null ? '当前配置无效，请重新选择并保存。'
      : pending ? '已保存。重启 Pi 后应用到模型和绘图，新开的 Pi 登录窗口和命令行立即使用新设置。'
      : '用于模型、绘图、Pi 登录和命令行。网络设置在进程启动时读取。';
  }
  function select(next) {
    mode = next;
    for (const [key, button] of Object.entries(buttons)) button.setAttribute('aria-pressed', key === mode);
    url.disabled = $('piProxyField').hidden = mode !== 'proxy';
    $('piNetHelp').textContent = help[mode];
    update();
  }
  function reset() {
    previous = latest.saved;
    const custom = previous && !Object.hasOwn(buttons, previous);
    url.value = custom ? previous : '';
    select(custom ? 'proxy' : previous ?? 'inherit');
  }
  for (const [key, button] of Object.entries(buttons)) button.onclick = () => select(key);
  url.oninput = update;
  $('piNetReset').onclick = reset;
  $('piNetRestart').onclick = () => {
    if (!bridges) return $('restart').click();
    if (confirm('重启 Pi 以应用网络设置？Pi 的在途请求可能中断。'))
      return act('bridge-settings',{revision:bridges.revision,restart:'pi'},'Pi 已重新加载');
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if ($('piNetSave').disabled) return;
    saving = true;
    update();
    try {
      if (await act('pi-network', { previous, proxy: value() }, '已保存 Pi 网络设置')) reset();
    } finally {
      saving = false;
      update();
    }
  };
  return data => {
    bridges=data.bridges;
    form.hidden = !data.piNetwork || !!bridges && !bridges.settings.enabled.includes('pi');
    $('piNetRestart').textContent=bridges?'重启 Pi':'重启机器人';
    if (form.hidden) return;
    const clean = !latest || value() === previous;
    latest = data.piNetwork;
    if (clean && previous !== latest.saved) reset();
    else update();
  };
}

export function piLogin(client) {
  const { exclusive, refresh } = client;
  const network = piNetworkPanel(client);
  let state, session;
  const panel = $('piPanel');
  const accounts = { frame: $('piFrame'), status: $('piLoading') };
  const roles = { frame: $('roleFrame'), status: $('roleLoading') };

  async function piRequest(path, body, keepalive = false) {
    const response = await adminFetch('/api/' + path, {
      method: 'POST',
      keepalive,
      signal: AbortSignal.timeout(18000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Pi 服务不可用。');
    return data;
  }

  function showMode() {
    const editing = session?.view === roles;
    $('roleList').hidden = editing;
    $('roleEdit').hidden = editing || !state?.piWeb || !!state.bridges && !state.bridges.settings.enabled.includes('pi');
    $('roleCancel').hidden = !editing;
    $('piOpen').hidden = !state?.piWeb;
  }
  const release = ticket => piRequest('pi-session-close', { ticket }, true).catch(() => {});
  function close() {
    if (!session) return;
    const { view, ticket } = session;
    session = undefined;
    view.frame.hidden = view.status.hidden = true;
    view.frame.removeAttribute('src');
    if (ticket) void release(ticket);
    showMode();
  }
  function leaveEditor() {
    if (session?.applying || (session?.dirty && !confirm('放弃尚未保存的角色模型设置？'))) return false;
    close();
    return true;
  }
  panel.onclose = () => { if (session?.view === accounts) close(); };
  window.addEventListener('pagehide', close);
  $('piClose').onclick = () => panel.close();
  $('roleCancel').onclick = () => { if (leaveEditor()) $('roleEdit').focus(); };
  $('piOpen').onclick = () => open(accounts);
  const editRole = role => open(roles, role);
  $('roleEdit').onclick = () => editRole();

  // The inline assignment editor and the login dialog share a single Pi
  // process. Only the active frame gets its ticket, sent to its exact origin.
  async function open(view, role) {
    if (!state?.piWeb || (session && !leaveEditor())) return;
    const current = session = { view, role };
    showMode();
    view.status.hidden = false;
    view.status.textContent = view === roles ? '正在读取可用模型…' : '正在读取 Pi 提供商和登录状态…';
    if (view === accounts) panel.showModal();
    else $('roleCard').scrollIntoView?.({block:'nearest'});
    try {
      const { ticket, port } = await piRequest('pi-session', {});
      if (session !== current) return release(ticket);
      current.ticket = ticket;
      current.origin = 'http://127.0.0.1:' + port;
      view.frame.src = current.origin + '/';
    } catch (e) {
      if (session === current) view.status.textContent = e.message;
    }
  }
  for (const view of [accounts, roles]) {
    view.frame.onload = () => {
      if (session?.view !== view || !session.ticket || !view.frame.hasAttribute('src')) return;
      view.frame.contentWindow.postMessage({
        type: 'pi-open', ticket: session.ticket,
        ...(view === roles && { view: 'agents', role: session.role }),
        current: {
          provider: state.provider, model: state.model, ready: state.modelReady,
          agents: state.bridges ? Object.fromEntries(Object.entries(state.agentModels??{})
            .filter(([,target])=>target.bridge==='pi')) : state.agentModels,
        },
      }, session.origin);
    };
  }
  window.addEventListener('message', async event => {
    const current = session;
    if (!current?.ticket || current.applying || event.origin !== current.origin ||
        event.source !== current.view.frame.contentWindow) return;
    const { frame, status } = current.view;
    if (event.data === 'pi-ready') {
      status.hidden = true;
      frame.hidden = false;
      if (current.view === roles) $('roleCard').scrollIntoView?.({block:'start'});
      return;
    }
    if (event.data === 'pi-dirty' && current.view === roles) {
      current.dirty = true;
      return;
    }
    if (event.data !== 'pi-apply') return;
    current.dirty = false;
    current.applying = true;
    status.hidden = false;
    frame.hidden = true;
    status.textContent = 'Pi 配置已保存，正在更新模型…';
    try {
      if (state.bridges) {
        const {revision,settings}=state.bridges;
        if (settings.enabled.includes('pi') &&
            !await client.act('bridge-settings',{revision,restart:'pi'})) {
          status.textContent='Pi 配置已保存，请稍后单独重启 Pi。';
          return;
        }
        if (current.view===accounts) panel.close();
        else close();
        return;
      }
      const started = await exclusive(async () => {
        const previous = await requestRestart();
        current.ticket = undefined;
        await waitForRestart(previous, message => { status.textContent = message; });
        if (refresh) {
          await refresh();
          if (session === current) {
            if (current.view === accounts) panel.close();
            else close();
          }
        } else location.reload();
        return true;
      });
      if (!started) status.textContent = '配置已保存，管理台正忙。请稍后重启机器人以应用。';
    } catch (e) {
      status.textContent = '配置已保存。' + e.message;
    } finally {
      current.applying = false;
    }
  });

  function render(data) {
    network(data);
    state = data;
    showMode();
  }
  render.editRole = editRole;
  render.leaveRoles = () => session?.view !== roles || leaveEditor();
  return render;
}
