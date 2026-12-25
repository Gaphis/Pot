import { $, element, stamp } from './dom.js';

export function systemPanels({ act }, { labelText }) {
  let state;
  $('clearLog').onclick = () => {
    if (confirm('清空本次运行日志？')) return act('clear', { channel: 'log' });
  };
  for (const [id, target, title] of [
    ['help', 'guide', '接入指南'],
    ['network', 'net', 'QQ 网络设置'],
  ]) {
    $(id).onclick = () => {
      if (target === 'net') {
        if (!state) return;
        selectNetwork(state.proxy === 'direct');
        $('proxyUrl').value = state.proxy === 'direct' ? '' : state.proxy;
        $('netResult').textContent = '测试使用已保存的设置，不带账号凭据。';
      }
      for (const section of ['guide', 'net']) $(section).hidden = section !== target;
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
    $('netResult').textContent = (await act('network', { proxy }))
      ? '网络设置已保存。'
      : '保存失败，请检查代理地址。';
  };
  $('close').onclick = () => $('panel').close();
  $('probe').onclick = async () => {
    $('probe').disabled = true;
    $('netResult').textContent = '检测中…';
    const ok = await act('probe');
    $('netResult').textContent = ok
      ? state.entries.log.at(-1)?.text
      : '无法连接腾讯网关，请检查 QQ 网络配置。';
    $('probe').disabled = false;
  };

  return (data) => {
    state = data;
    const direct = data.proxy === 'direct';
    $('proxy').textContent = direct ? 'QQ 直连' : 'QQ 代理';
    $('netMode').textContent = direct ? '直连 · 忽略 WSL 环境代理' : '指定代理 · ' + data.proxy;
    const logs = [...data.entries.log, ...(data.runtime?.events ?? [])].sort((a,b)=>b.time-a.time);
    $('logs').replaceChildren(
      ...logs.map((e) => {
        const p = element('p', '');
        p.append(element('code', stamp(e.time)), element('span', labelText(e.text)));
        return p;
      }),
    );
    if (!logs.length) $('logs').append(element('p', '暂无日志'));
  };
}
