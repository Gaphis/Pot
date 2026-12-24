import { $, element, control, notice, stamp, prettyDate } from './dom.js';

export function drawingPanel(client) {
  const { act } = client;
  let state;
  let drawSignature = '';
  $('comfyOffload').onclick = () => act('comfy-release', { mode: 'vram' });
  $('comfyFree').onclick = () => act('comfy-release', { mode: 'all' });
  function showComfyMemory(queues) {
    const memory = queues?.memory;
    $('comfyMemory').hidden = !memory;
    if (!memory) return;
    const { releasing, last } = memory;
    $('comfyOffload').disabled = $('comfyFree').disabled =
      releasing || queues.named.running || !!queues.named.waiting;
    const gib = (n) => (n / 2 ** 30).toFixed(1) + ' GiB';
    const note = $('comfyNote');
    if (releasing) note.textContent = '正在向 ComfyUI 确认释放结果…';
    else if (!last) note.textContent = '切换模型时自动释放缓存。手动操作会影响本机 ComfyUI 的共享缓存。';
    else if (last.status === 'busy') note.textContent = 'ComfyUI 队列有任务，请在空闲时重试。';
    else if (last.status === 'failed')
      note.textContent = '释放未确认，请检查 ComfyUI 和 /free 的 wait 支持。';
    else
      note.textContent =
        stamp(last.time) +
        ' · ' +
        (last.mode === 'all' ? '已清理缓存' : '已卸载到内存') +
        ' · 可用显存 ' +
        gib(last.vramBefore) +
        ' → ' +
        gib(last.vramFree) +
        ' · 当时可用内存 ' +
        gib(last.ramFree) +
        (last.rssReleased == null ? '' : ' · 进程释放 ' + Math.round(last.rssReleased / 2 ** 20) + ' MiB');
  }
  function showDrawTokens() {
    const { rows = [], warning } = state.drawTokens ?? {};
    const queues = state.drawings;
    showComfyMemory(queues);
    if (queues) {
      const line = (name, q) =>
        name + ' ' + (q.running ? '绘制中' : '空闲') + ' · 等待 ' + q.waiting + '/' + queues.maxWaiting;
      $('drawQueues').textContent = queues.configured
        ? (queues.regularProvider ? line('默认 · ' + queues.regularProvider, queues.regular) : '普通未配置') +
          ' ｜ ' +
          line('指定模型', queues.named) +
          ' · ' +
          queues.endpoints.join('、')
        : '尚未配置绘图服务，可先登记授权。';
    }
    const signature = JSON.stringify([rows, warning]);
    if (signature === drawSignature) return;
    drawSignature = signature;
    $('drawCount').textContent =
      '未绑定 ' +
      rows.filter((r) => !r.bound && !r.revoked).length +
      ' · 已绑定 ' +
      rows.filter((r) => r.bound && !r.revoked).length;
    $('drawNote').textContent = warning || '同一机器人的同一 OpenID 跨会话共用授权。停用后不能重新绑定。';
    $('drawRows').replaceChildren(
      ...rows.map((r) => {
        const row = element('div', '', 'drawItem');
        const info = element('div', '');
        const status = r.revoked ? '已停用' : r.bound ? '已绑定' : '未绑定';
        info.append(element('b', status + ' · ' + r.fingerprint));
        if (r.userId) info.append(element('small', '用户 ' + r.userId));
        info.append(element('small', prettyDate(r.revoked || r.bound || r.created)));
        row.append(info);
        if (!r.revoked)
          row.append(
            control('停用', () => {
              if (confirm('永久停用此 Token？已绑定的用户将失去指定模型权限。'))
                act('draw-token-revoke', { id: r.id }, 'Token 已停用');
            }),
          );
        return row;
      }),
    );
  }
  $('drawGenerate').onclick = async () => {
    if (client.busy || !state) return;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    try {
      await navigator.clipboard.writeText(token);
      $('drawToken').value = token;
      notice('已复制随机 Token，点击录入后生效。');
    } catch {
      notice('无法复制，请允许剪贴板访问或手动粘贴随机 Token。');
    }
  };
  $('drawForm').onsubmit = async (e) => {
    e.preventDefault();
    if (client.busy || !state) return;
    const token = $('drawToken').value.trim();
    if (!token || /\s/u.test(token)) return notice('Token 不能为空或包含空白字符。');
    if (await act('draw-token-add', { token }, '已录入绘图 Token')) $('drawToken').value = '';
  };

  return (data) => {
    state = data;
    showDrawTokens();
  };
}
