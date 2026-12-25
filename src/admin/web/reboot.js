import { $, notice } from './dom.js';

// A restart is not a state mutation that returns the next dashboard snapshot.
// Submit once, then only poll the read-only health endpoint.
export async function requestRestart() {
  const response = await fetch('/api/restart', {
    method: 'POST',
    headers: { 'X-Pot': 'admin', 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  if (response.status !== 202 || result.restarting !== true || !result.instanceId)
    throw new Error(result.error || '未确认服务接受了重启请求，请检查服务状态。');
  return result.instanceId;
}

export async function waitForRestart(previous, progress = () => {}) {
  const deadline = Date.now() + 65000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 400));
    let data;
    try {
      const response = await fetch('/api/health', {
        headers: { 'X-Pot': 'admin' },
        cache: 'no-store',
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) continue;
      data = await response.json();
    } catch {
      continue;
    }
    const { instanceId, runtime } = data;
    if (runtime?.requiresFullRestart) throw new Error('管理程序已变化，请完整重启 Pot。');
    if (runtime?.phase === 'backoff')
      throw new Error('机器人启动失败，管理台会自动重试。请检查运行日志。');
    if (runtime?.phase && runtime.phase !== 'ready') {
      progress(runtime.events?.at(-1)?.text ?? '正在切换机器人实例…');
      continue;
    }
    if (instanceId && instanceId !== previous) return;
  }
  throw new Error('暂未确认新实例上线。请检查启动终端，或重新检查服务状态。');
}

export function restartPanel(client, reload = client.refresh ?? (() => location.reload())) {
  const dialog = $('restartPanel');
  const open = $('restart');
  const cancel = $('restartCancel');
  const confirm = $('restartConfirm');
  const status = $('restartStatus');
  const work = $('restartWork');
  let available = false, running = false, previous;

  function reset() {
    status.classList.remove('error');
    status.textContent = available ? '' : '机器人进程正在切换，请稍后再试。';
    cancel.textContent = available && !previous ? '取消' : '关闭';
    confirm.hidden = !available;
    confirm.textContent = previous ? '重新检查' : '确认重启';
  }
  open.onclick = () => {
    if (client.busy || running) return notice('有操作正在执行，请稍后再试。');
    reset();
    dialog.showModal();
  };
  cancel.onclick = () => { if (!running) dialog.close(); };
  dialog.oncancel = e => { if (running) e.preventDefault(); };
  confirm.onclick = async () => {
    if (!available || running || !dialog.open) return;
    if (client.busy) return notice('有操作正在执行，请稍后再试。');
    await client.exclusive(async () => {
      running = confirm.disabled = cancel.disabled = true;
      status.classList.remove('error');
      status.textContent = '正在请求重启…';
      try {
        previous ??= await requestRestart();
        confirm.textContent = '等待上线…';
        status.textContent = '正在等待机器人重新上线…';
        await waitForRestart(previous,message=>{status.textContent=message;});
        previous=undefined;
        await reload();
        dialog.close();
      } catch (error) {
        reset();
        status.classList.add('error');
        status.textContent = error instanceof TypeError || error.name === 'TimeoutError'
          ? '无法确认重启请求，请检查本地服务状态。' : error.message;
      } finally {
        running = confirm.disabled = cancel.disabled = false;
      }
    });
  };

  return state => {
    if (previous && (state.runtime?.phase==='backoff' || state.instanceId!==previous))
      previous=undefined;
    available = state.canRestart === true;
    open.disabled = !!state.runtimeOnly && !available;
    const lanes = [state.drawings?.regular, state.drawings?.named];
    const drawings = lanes.reduce((n, lane) => n + Number(!!lane?.running) + (lane?.waiting ?? 0), 0);
    const background = state.background?.length ?? 0;
    const scheduled = state.scheduledTasks?.rows.filter(row => row.status === 'running').length ?? 0;
    const counts = [
      drawings && '绘图 ' + drawings + ' 项',
      background && '后台任务 ' + background + ' 项',
      scheduled && '执行中的定时任务 ' + scheduled + ' 项',
    ].filter(Boolean);
    work.hidden = !counts.length;
    work.textContent = counts.length ? '当前有' + counts.join('、') + '。' : '';
  };
}
