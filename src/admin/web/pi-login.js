import { $ } from './dom.js';
import { requestRestart, waitForRestart } from './reboot.js';

export function piLogin({ exclusive, refresh }) {
  let state, session;
  const panel = $('piPanel');
  const accounts = { frame: $('piFrame'), status: $('piLoading') };
  const roles = { frame: $('roleFrame'), status: $('roleLoading') };

  async function piRequest(path, body, keepalive = false) {
    const response = await fetch('/api/' + path, {
      method: 'POST',
      keepalive,
      signal: AbortSignal.timeout(18000),
      headers: { 'X-Pot': 'admin', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Pi 服务不可用。');
    return data;
  }

  function showMode() {
    const editing = session?.view === roles;
    $('roleList').hidden = editing;
    $('roleEdit').hidden = editing || !state?.piWeb;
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
        current: { provider: state.provider, model: state.model, ready: state.modelReady, agents: state.agentModels },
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
    status.textContent = 'Pi 配置已保存，正在重启机器人…';
    try {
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
    state = data;
    showMode();
  }
  render.editRole = editRole;
  render.leaveRoles = () => session?.view !== roles || leaveEditor();
  return render;
}
