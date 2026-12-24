import { $, notice } from './dom.js';

// One poll loop, one mutation at a time. Stale GETs cannot overwrite a POST.
export function createClient(render) {
  let state,
    busy = false,
    fetching = false,
    requestNo = 0;
  function health(up) {
    const el = $('health');
    el.classList.toggle('down', !up);
    el.lastChild.textContent = up ? '本地服务正常' : '服务离线';
  }
  async function request(action, body) {
    const n = ++requestNo;
    const options = { headers: { 'X-Pot': 'admin' }, signal: AbortSignal.timeout(10000) };
    if (body) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    } else if (state) options.headers['X-Pot-Version'] = String(state.version);
    let response;
    try {
      response = await fetch('/api/' + action, options);
    } catch {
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

    const init = !state;
    state = data;
    render(data, init);
  }
  async function poll() {
    if (busy || fetching || document.hidden) return;
    fetching = true;
    try {
      await request('state');
    } catch {
    } finally {
      fetching = false;
    }
  }

  async function exclusive(action) {
    if (busy || !state) return false;
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
    }
  }
  function act(action, body = {}, success) {
    return exclusive(async () => {
      try {
        await request(action, body);
        if (success) notice(success);
        return true;
      } catch (err) {
        notice(err.message);
        return false;
      }
    });
  }
  function start() {
    document.addEventListener('visibilitychange', poll);
    setInterval(poll, 2000);
    poll();
  }
  return {
    start,
    poll,
    act,
    exclusive,
    get busy() {
      return busy;
    },
  };
}
