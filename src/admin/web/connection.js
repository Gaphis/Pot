import { $, element, control, notice, number, stamp } from './dom.js';

export function connectionPanel({ act, poll }, { peerTitle, scopeTitle }) {
  let state,
    mode = 'forward',
    forwardUrl = '',
    manual = false,
    peerList = '';
  const connected = () => state && !['idle', 'error'].includes(state.phase);
  function changeMode(next) {
    if (!state) return;
    if (mode === 'forward' && $('url').value) forwardUrl = $('url').value;
    if (mode !== next) $('secret').value = $('token').value = '';
    mode = next;
    for (const button of $('modes').children)
      button.setAttribute('aria-pressed', button.dataset.mode === mode);
    const reverse = mode === 'reverse';
    $('url').value = reverse ? state.reverse : forwardUrl;
    $('url').readOnly = reverse;
    $('copy').hidden = !reverse;
    $('urlLabel').textContent = reverse ? '本机接收地址' : '协议端地址';
    $('optional').textContent = reverse ? '必填 · 与协议端设置一致' : '可选 · 仅在内存中保留';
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
    $('savedStatus').textContent = saved.warning
      ? '请检查本机登录记录'
      : saved.autoConnect
        ? '本机已加密保存 · 启动时自动登录'
        : '本机已加密保存 · 自动登录已暂停';
    $('saveWarning').textContent = saved.warning;
    $('saveWarning').hidden = !saved.warning;
    $('resume').hidden = !resumable;
    $('savedApp').textContent = 'AppID · ' + saved.appId;
    $('qrIntro').hidden = active || manual || resumable;
    $('credentials').hidden = active || !manual;
    $('authMethod').hidden = active;
    $('authMethod').textContent = manual ? '改用手机 QQ 扫码' : '使用 AppID 和 AppSecret';
    const showAccess = online || (qq && state.revocationOnly);
    $('qqAccess').hidden = !showAccess;
    const disconnecting = state.phase === 'disconnecting';
    $('connect').disabled = disconnecting;
    $('qrPanel').hidden = !active || online || disconnecting;
    $('qrHelp').textContent =
      state.phase === 'retrying'
        ? '正在等待自动重连，可随时断开。'
        : state.phase === 'checking'
          ? '正在验证凭据并接入腾讯网关…'
          : state.qr
            ? '请使用手机 QQ 扫码，选择机器人并确认授权'
            : '正在获取腾讯授权二维码…';
    const canvas = $('qr');
    canvas.hidden = !state.qr;
    if (state.qr) {
      const size = state.qr.length * 5;
      canvas.height = canvas.width = size;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#111';
      state.qr.forEach((row, y) =>
        row.forEach((v, x) => {
          if (v) ctx.fillRect(x * 5, y * 5, 5, 5);
        }),
      );
    } else canvas.width = 0;
    if (showAccess) showDialogues();
    $('save').hidden = qq;
    $('save').disabled = active;
    $('save').querySelector('span').textContent = '保存配置';
    $('connect').classList.toggle('stop', active);
    $('connect').querySelector('span').textContent = active
      ? state.phase === 'pairing'
        ? '取消扫码'
        : '断开连接'
      : qq
        ? manual
          ? '连接官方机器人'
          : resumable
            ? '免扫码连接'
            : '扫码连接'
        : mode === 'reverse'
          ? '开始监听'
          : '连接协议端';
    const showStatus = state.official === qq && state.phase !== 'idle';
    $('phase').textContent = showStatus
      ? {
          waiting: '等待接入',
          pairing: '等待扫码',
          connecting: '连接中',
          checking: '检查账号中',
          online: '账号在线',
          retrying: '等待重连',
          disconnecting: '正在断开',
          error: '连接失败',
        }[state.phase]
      : '未连接';
    document.querySelector('.hero').dataset.phase = showStatus ? state.phase : 'idle';
    const id = state.identity;
    $('detail').textContent = !showStatus
      ? qq
        ? '等待绑定 QQ 官方机器人'
        : '等待接入 OneBot 11 协议端'
      : state.detail ||
        (id
          ? id.name + ' · ' + id.id
          : state.phase === 'waiting'
            ? '请在协议端填写本机接收地址与令牌'
            : state.phase === 'pairing'
              ? '请在手机 QQ 确认授权'
              : '正在确认连接和账号状态…');
    $('connectionStatus').textContent = [$('phase').textContent, $('detail').textContent].filter(Boolean).join(' · ');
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
  function showDialogues() {
    const rows = state.dialogues ?? [];
    const pending = state.peers.filter((p) => !rows.some((d) => d.kind === p.kind && d.id === p.id));
    const signature = JSON.stringify([
      rows.map(({profiles, ...room}) => room), pending, state.allowSend, state.modelReady, state.revocationOnly,
    ]);
    if (peerList === signature) return;
    peerList = signature;
    function updatePeer(d, read, reply) {
      if (
        read &&
        !d.read &&
        !confirm(
          '允许处理此会话的新消息并建立独立画像？群消息正文会按存档设置保存在本机，消息、图片和画像增量可能发送给模型服务并计费。' +
            (reply ? '将同时开启真实回复。' : ''),
        )
      )
        return;
      if (read && d.read && reply && !d.reply && !confirm('确认向此会话发送真实自动回复？')) return;
      act('qq-mode', { appId: state.qq.appId, id: d.id, kind: d.kind, read, reply }, '已保存会话权限');
    }
    const list = rows.map((d) => {
      const box = element('div', '', 'dialogue');
      const head = element('div', '', 'dialogueHead');
      const title = element('b', peerTitle(d));
      title.title = d.id + ' · ' + d.scope;
      head.append(title, element('small', d.kind === 'group' ? '群聊' : '私聊'));
      const choices = element('div', '', 'dialogueChoices');
      const toggle = (label, checked, handler) => {
        const b = control(label, handler, 'toggle');
        b.setAttribute('role', 'switch');
        b.setAttribute('aria-checked', String(checked));
        b.setAttribute('aria-label', peerTitle(d) + ' ' + label);
        return b;
      };
      const read = toggle('允许读取', d.read, () => updatePeer(d, !d.read, !state.revocationOnly && d.requestedReply));
      const reply = toggle('允许回复', d.requestedReply, () => updatePeer(d, d.read, !d.requestedReply));
      read.disabled = !!state.revocationOnly && !d.read;
      reply.disabled = !d.read || ((state.revocationOnly || !state.allowSend) && !d.requestedReply);
      choices.append(read, reply);
      box.append(head, choices);
      if (state.revocationOnly)
        box.append(element('p', '重连期间仅可撤销已有权限。恢复连接后可重新开启。', 'hint'));
      else if (d.noticeOnly)
        box.append(element('p', '模型暂不可用。仅向私聊或被 @ 的群发送简短提示，每个会话每分钟最多一次。', 'hint'));
      else if (!d.read || d.requestedReply !== d.reply)
        box.append(
          element('p', d.read ? '发送未授权或模型未就绪，当前只读。' : '已停止读取和回复。', 'hint'),
        );
      return box;
    });
    $('dialogues').replaceChildren(
      ...(list.length ? list : [element('p', '尚无会话，先向机器人发送消息。', 'hint')]),
    );
    $('peers').replaceChildren(
      ...pending.map((d) => control('＋ 接入并只读 · ' + peerTitle(d), () => updatePeer(d, true, false))),
    );
  }
  function parseIds(value) {
    return value
      .trim()
      .split(/[,，\s]+/)
      .filter(Boolean);
  }
  function settings() {
    return {
      mode,
      url: mode === 'reverse' ? forwardUrl : $('url').value.trim(),
      token: $('token').value,
      groups: parseIds($('groups').value),
      friends: parseIds($('friends').value),
    };
  }
  $('connection').onsubmit = async (e) => {
    e.preventDefault();
    if (connected()) {
      manual = false;
      return act('disconnect');
    }
    if (mode === 'official') {
      if (!manual && state.saved.appId && state.saved.exists) return act('qq-resume');
      const credentials = { appId: $('appId').value.trim(), appSecret: $('secret').value.trim() };
      if (manual && (!credentials.appId || !credentials.appSecret))
        return notice('请填写 AppID 和 AppSecret。');
      $('secret').value = '';
      if (await act(manual ? 'qq-connect' : 'qq-bind', manual ? credentials : {})) {
        manual = false;
        setTimeout(poll, 400);
      }
      return;
    }
    if (await act('connect', settings())) {
      $('token').type = 'password';
      $('token').value = '';
      setTimeout(poll, 200);
    }
  };
  $('save').onclick = () => act('save', settings(), '配置已保存，令牌仅用于连接');
  for (const b of $('modes').children) b.onclick = () => changeMode(b.dataset.mode);
  $('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(state.reverse);
      notice('已复制地址');
    } catch {
      $('url').select();
      notice('请复制选中的地址');
    }
  };
  $('reveal').onclick = () => {
    $('token').type = $('token').type === 'password' ? 'text' : 'password';
  };
  $('auto').onclick = () => {
    if (state.suspendedSending) return act('send-mode', { enabled: false });
    const scope = state.privateOnly ? '白名单内的私聊' : '自动回复群和白名单私聊';
    if (
      state.sending ||
      confirm(
        '将' +
          scope +
          '的新消息、显示名及相关上下文发给 ' +
          state.model +
          ' 并自动回复？模型调用可能计费。' +
          (state.official && state.images ? '启用的视觉模型也会收到原图。' : ''),
      )
    ) {
      act('send-mode', { enabled: !state.sending });
    }
  };

  return (data, init) => {
    state = data;
    if (init) {
      forwardUrl = data.config.url;
      $('groups').value = data.config.groups.join(', ');
      $('friends').value = data.config.friends.join(', ');
      $('appId').value = data.qq.appId;
      changeMode(data.official || (!connected() && location.hash === '#qq') ? 'official' : data.config.mode);
      $('address').textContent = location.host;
    }
    if (connected() && mode !== (data.official ? 'official' : data.config.mode))
      changeMode(data.official ? 'official' : data.config.mode);
    connectionView();
    $('sendMode').querySelector('span').textContent = data.sending
      ? data.privateOnly
        ? '仅私聊回复'
        : '白名单真实收发'
      : data.monitoring
        ? '仅门控 · 不回复'
        : '仅接收';
    $('observation').hidden = !data.official || !data.identity || !data.observations.length;
    if (data.managed)
      $('sendMode').querySelector('span').textContent =
        '读取 ' +
        data.dialogues.filter((d) => d.read).length +
        ' · 回复 ' +
        data.dialogues.filter((d) => d.reply).length;
    $('gateStats').replaceChildren(
      ...data.observations.map((o, i) => {
        const rows = data.usage.session.rows.filter((r) => r.gateGroup === o.label);
        const tokens =
          rows.length && rows.every((r) => r.calls === r.missing)
            ? '—'
            : number.format(rows.reduce((sum, r) => sum + r.totalTokens, 0));
        const scope = {
          all: '全部消息',
          only_mention: '仅收 @',
          mention_and_context: '@ 和上下文',
          restricted: '腾讯未开放范围查询',
          unknown: '接收范围未知',
        }[o.scope];
        const peer = data.dialogues.find((d) => d.scope === o.label);
        return element(
          'p',
          scopeTitle(o.label) +
            ' · ' +
            (peer?.kind === 'friend' ? '只读' : scope) +
            ' · 本次 ' +
            o.messages +
            ' 条 · 通过 ' +
            o.passed +
            ' 批 · 跳过 ' +
            o.skipped +
            ' 批 · ' +
            tokens +
            ' Token',
          'hint',
        );
      }),
    );
    for (const k of ['received', 'replies', 'sent']) $(k).textContent = data.counts[k];
    $('auto').hidden = data.managed || !(data.suspendedSending || (data.allowSend && data.identity));
    $('auto').textContent = data.suspendedSending ? '取消恢复自动回复' : data.sending ? '停止自动回复' : '开启自动回复';
    $('liveHint').textContent = data.sending
      ? data.privateOnly
        ? '仅回复白名单内的私聊。'
        : '只向自动回复群和白名单私聊回发。'
      : data.monitoring
        ? '仅门控群正在测试，自动回复已关闭。'
        : data.modelReady
          ? '仅接收，不调用模型。'
          : '仅接收，请检查模型开关、密钥和余额。';
    if (data.managed && data.modelReady)
      $('liveHint').textContent='读取与回复按会话独立控制。只读会话仍更新画像。';
    const pauses=data.modelPauses ?? [];
    const reason={
      AUTH_FAILED:'认证失败',NO_KEY:'缺少凭据',INSUFFICIENT_BALANCE:'余额不足',
      RATE_LIMITED:'请求限流',NETWORK_ERROR:'网络连接失败',PROVIDER_ERROR:'服务暂不可用',
    };
    const hints=pauses.map(p=>p.provider+(p.model?'/'+p.model:'')+' · '+
      (reason[p.code] ?? '暂停')+' · '+stamp(p.retryAt)+' 后按需再试');
    if (!data.modelReady) {
      const needsSetup=['main','interest'].filter(role=>['offline','unconfigured'].includes(data.agentModels?.[role]?.reason));
      $('liveHint').textContent=needsSetup.length
        ? needsSetup.map(role=>role==='main'?'主回复':'兴趣门控').join('、')+'未就绪，请检查对应模型桥和登录设置。'
        : data.modelRecovering ? '模型桥连接中断，正在自动恢复。' :
        hints.length ? hints.join('。') :
        data.profile==='pi' ? '模型未就绪，请检查 Pi 登录与模型设置。' : '模型未就绪，请检查模型开关、密钥和余额。';
    } else if(hints.length) $('liveHint').textContent+=' 局部模型暂不可用：'+hints.join('。');
  };
}
