import { adminFetch } from './access.js';
import { $, notice } from './dom.js';

// One poll loop, one mutation at a time. Stale GETs cannot overwrite a POST.
export function createClient(render) {
  let state,
    busy = false,
    fetching = false,
    requestNo = 0,
    loadedView;
  const currentView = () => ({sessions:'full',plugins:'plugins',interest:'interest'})[document.body.dataset.page] ?? 'compact';
  function health(up) {
    $('offline').hidden = up;
    if (up) $('updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const el = $('health');
    el.classList.toggle('down', !up);
    el.lastChild.textContent = up ? '本地服务正常' : '服务离线';
  }
  async function request(action, body, force=false) {
    const n = ++requestNo;
    const view = currentView();
    // Include both the HTTP upload and worker budgets for large imports.
    const timeout = action === 'bridge-settings' ? 325_000 : action === 'sticker-import' ? 70_000 :
      action === 'sticker-clear-retained' ? 35_000 : 10_000;
    const options = { headers: {}, signal: AbortSignal.timeout(timeout) };
    if (view!=='full') options.headers['X-Pot-View'] = view;
    if (body) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    } else if (!force && state && !state.runtimeOnly && (view==='compact' || loadedView===view)) {
      options.headers['X-Pot-Version'] = String(state.version);
      if (state.entries && state.usage && state.instanceId && Number.isSafeInteger(state.usageRevision))
        options.headers['X-Pot-Delta'] = state.instanceId + ':' + state.usageRevision;
    }
    let response;
    try {
      response = await adminFetch('/api/' + action, options);
    } catch {
      if (action==='sticker-import' && options.signal.aborted)
        throw new Error('等待导入结果超时，请先刷新图库核对。');
      if (n === requestNo) {
        health(false);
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
    if (n !== requestNo) return;
    if (!response.ok) throw new Error(data.error || '操作失败');

    if (state?.siteVersion && data.siteVersion && state.siteVersion!==data.siteVersion) {
      location.reload();
      return;
    }
    const init = !state || state.runtimeOnly || state.instanceId !== data.instanceId;
    if (data.entryDelta) {
      const patch = data.entryDelta;
      const apply = (rows, {keep,append,updates}) => {
        const next = keep ? rows.slice(-keep).concat(append) : append;
        for (const {index,row} of updates ?? []) next[index] = row;
        return next;
      };
      if (init || patch.base !== state.version) return request('state',undefined,true);
      data.entries = {
        live:apply(state.entries.live,patch.live),
        log:apply(state.entries.log,patch.log),
      };
      if (!data.usage) data.usage = state.usage;
      delete data.entryDelta;
    }
    loadedView = data.runtimeOnly ? undefined : view;
    state = data;
    render(data, init);
  }
  async function poll() {
    if (busy || fetching || document.hidden || document.body.classList.contains('control-locked')) return false;
    fetching = true;
    const view = currentView();
    try {
      await request('state');
      return true;
    } catch {
      return false;
    } finally {
      fetching = false;
      if (view!==currentView()) void poll();
    }
  }

  async function exclusive(action) {
    if (busy || !state) return false;
    busy = true;
    ++requestNo;
    const view = currentView();
    try {
      return await action();
    } finally {
      busy = false;
      if (view!==currentView()) void poll();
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
    refresh: () => request('state', undefined, true),
    act,
    exclusive,
    get busy() {
      return busy;
    },
  };
}
