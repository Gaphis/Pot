import { $ } from './dom.js';
import { requestRestart, waitForRestart } from './reboot.js';

export function piLogin({ exclusive, refresh }) {
  let state;
  // Login takes place on the separate loopback origin owned by Pi. Only pass
  // the session ticket to this frame, and accept a restart from this frame alone.
  let piSession,
    piOpening = 0;
  const piFrame = $('piFrame'),
    piPanel = $('piPanel');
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
  function closePi() {
    piOpening++;
    if (piSession) void piRequest('pi-session-close', { ticket: piSession.ticket }, true).catch(() => {});
    piSession = undefined;
    piFrame.hidden = true;
    piFrame.removeAttribute('src');
  }
  piPanel.onclose = closePi;
  window.addEventListener('pagehide', closePi);
  $('piClose').onclick = () => piPanel.close();
  $('piOpen').onclick = async () => {
    const n = ++piOpening;
    $('piLoading').hidden = false;
    $('piLoading').textContent = '正在读取 Pi 提供商和登录状态…';
    piPanel.showModal();
    try {
      const { ticket, port } = await piRequest('pi-session', {});
      if (n !== piOpening || !piPanel.open) {
        void piRequest('pi-session-close', { ticket }).catch(() => {});
        return;
      }
      piSession = { ticket, origin: 'http://127.0.0.1:' + port };
      piFrame.src = piSession.origin + '/';
    } catch (e) {
      if (n === piOpening) $('piLoading').textContent = e.message;
    }
  };
  piFrame.onload = () => {
    if (!piSession || !piFrame.hasAttribute('src')) return;
    piFrame.contentWindow.postMessage(
      {
        type: 'pi-open',
        ticket: piSession.ticket,
        current: {
          provider: state.provider,
          model: state.model,
          ready: state.modelReady,
          agents: state.agentModels,
        },
      },
      piSession.origin,
    );
  };
  window.addEventListener('message', async (event) => {
    if (!piSession || event.origin !== piSession.origin || event.source !== piFrame.contentWindow) return;
    if (event.data === 'pi-ready') {
      $('piLoading').hidden = true;
      piFrame.hidden = false;
      return;
    }

    if (event.data !== 'pi-apply') return;
    await exclusive(async () => {
      $('piLoading').textContent = 'Pi 配置已更新，正在重启机器人…';
      $('piLoading').hidden = false;
      piFrame.hidden = true;
      try {
        const previous = await requestRestart();
        piSession = undefined;
        await waitForRestart(previous,message=>{ $('piLoading').textContent=message; });
        if (refresh) {
          await refresh();
          piPanel.close();
        } else location.reload();
      } catch (e) {
        $('piLoading').textContent = e.message;
      }
    });
  });
  return (data) => {
    state = data;
    $('piOpen').hidden = !data.piWeb;
  };
}
