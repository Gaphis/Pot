import { $, element, control, notice, prettyDate } from './dom.js';

export function memberPanel({ act }, { scopeTitle }) {
  let state;
  function personalityBot() {
    return state?.phase === 'online' && state.identity
      ? (state.official ? 'qq:' : 'ob11:') + state.identity.id
      : '';
  }
  function authorizePersonality(target, label) {
    const bot = personalityBot();
    if (!bot || !confirm('确认允许 ' + label + ' 在此机器人的所有可回复会话中修改全局人设并重启服务？'))
      return false;
    return act('personality-grant', { bot, ...target }, '人格更新权限已保存');
  }
  $('personalityForm').onsubmit = async (e) => {
    e.preventDefault();
    const userId = $('personalityUser').value.trim();
    if (!userId) return;
    if (await authorizePersonality({ userId }, userId)) $('personalityUser').value = '';
  };
  function showPersonalityAccess() {
    const access = state.personality;
    $('personalityAccess').hidden = !access;
    if (!access) return;
    const bot = personalityBot();
    const { accounts, available, warning } = access;
    $('personalityCount').textContent = accounts.length ? '已授权 ' + accounts.length + ' 项' : '无人授权';
    $('personalityHint').textContent = state.official
      ? '可在「实时消息 → 发言者」按成员授权，或填写当前机器人的用户 OpenID。请核对短 ID，昵称可能重复。'
      : '输入 OneBot 机器人收到的发送者 QQ 号。';
    $('personalityForm').hidden = !bot || !available || !!warning;
    $('personalityUser').placeholder = state.official ? '用户 OpenID（非 QQ 号）' : '发送者 QQ 号';
    $('personalityNote').textContent =
      warning ||
      (!available
        ? '当前系统不支持自动重启，更新已停用。'
        : !bot
          ? '连接机器人后可添加授权。'
          : '更新模型将读取当前人设和请求。建议私聊发送，避免在群内公开人设。');
    $('personalityRows').replaceChildren(
      ...accounts.map((a) => {
        const row = element('div', '', 'drawItem');
        const info = element('div', '');
        const member = state.members?.rows.find((m) => m.scope === a.scope && m.id === a.id);
        info.append(element('b', [member?.card || member?.username, a.id].filter(Boolean).join(' · ')));
        info.append(element('small', a.bot + ' · ' + (a.scope ? scopeTitle(a.scope) : '手动指定')));
        row.append(
          info,
          control('撤销', () => act('personality-revoke', { grant: a.grant }, '授权已撤销')),
        );
        return row;
      }),
    );
  }
  let selectedProfile;
  async function openProfile(group, key) {
    const payload = { group, key };
    try {
      const res = await fetch('/api/profile-read', {
        method: 'POST',
        headers: { 'X-Pot': 'admin', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      selectedProfile = payload;
      $('memberTitle').textContent =
        scopeTitle(group.slice(0, 12)) + ' · ' + data.name + ' · 画像 v' + data.revision;
      $('memberInfo').textContent =
        '上次 ' +
        prettyDate(data.last) +
        ' · 下次 ' +
        prettyDate(data.due) +
        ' · 近期话题仅在相关时参考，有效期 ' +
        state.profileRefresh.recentDays +
        ' 天' +
        ' · 待处理 ' +
        data.pending +
        ' 条' +
        (data.running ? ' · 刷新中' : data.requested.length ? ' · 已申请刷新' : '') +
        (data.error ? ' · ' + data.error : '') +
        (data.gap ? ' · 有原话已过期' : '') +
        (data.dirty ? ' · 文件待重建' : '');
      $('memberMD').textContent =
        data.markdown?.replace(
          /^会话 ([a-f0-9]{12}) · /m,
          (_, scope) => '会话 ' + scopeTitle(scope) + ' · ',
        ) || '首次刷新后生成 Markdown 画像。';
      $('facts').replaceChildren(
        ...data.facts.map((f) => {
          const row = element('div', '', 'fact');
          const submit = async (text) => {
            if (
              await act(
                'profile-edit',
                { ...payload, revision: data.revision, ref: f.ref, text },
                '修订已保存',
              )
            )
              await openProfile(group, key);
          };
          row.append(
            element('b', (f.kind === 'activity' ? '近期话题' : '长期特征') + ' · ' + f.ref + ' · ' + f.topic),
            element('p', f.text),
            ...f.evidence.map((e) => element('p', prettyDate(e.at) + ' · ' + e.excerpt, 'hint')),
            control('纠正', () => {
              const v = prompt('修正本条内容（最多 80 字）', f.text)?.trim();
              if (v && v !== f.text) submit(v);
            }),
            control('撤销条目', () => {
              if (confirm('立即移除这条画像信息及其历史版本？')) submit(undefined);
            }),
          );
          return row;
        }),
      );
      $('refreshProfile').disabled = !data.pending || data.running;
      $('refreshProfile').onclick = async () => {
        if (await act('profile-refresh', payload, '已申请刷新，任务在后台执行'))
          await openProfile(group, key);
      };
      $('reloadProfile').onclick = () => openProfile(group, key);
      $('deleteProfile').onclick = async () => {
        if (
          confirm('删除此会话内该成员的画像、证据和待处理发言？此操作无法撤销。') &&
          (await act('profile-delete', { ...payload, revision: data.revision }, '已删除'))
        )
          $('memberPanel').close();
      };
      if (!$('memberPanel').open) $('memberPanel').showModal();
    } catch (e) {
      notice(e.message || '读取画像失败');
    }
  }
  $('memberClose').onclick = () => $('memberPanel').close();
  $('memberPanel').onclose = () => {
    selectedProfile = undefined;
    $('memberMD').textContent = '';
    $('facts').replaceChildren();
  };
  function showMembers() {
    const rows = state.members?.rows ?? [];
    const warning = state.members?.warning;
    $('members').hidden = !state.official || (!rows.length && !warning);
    const named = rows.filter((r) => r.card || r.username).length;
    $('memberStatus').textContent = '发言者 · ' + rows.length + ' 人 · 已知名称 ' + named + ' 人';
    $('memberHint').textContent = warning || '按会话单独统计。名称来自 QQ 消息，缺少资料时使用短 ID。';
    if (!$('members').open) return;
    const table = document.createElement('table');
    const header = table.createTHead().insertRow();
    for (const title of [
      '会话',
      '群名片 / 昵称',
      '画像',
      '成员短 ID',
      '人格更新',
      '角色',
      '头像字段',
      '发言数',
      '历史名称',
    ]) {
      header.append(element('th', title));
    }
    const body = table.createTBody();
    const role = { owner: '群主', admin: '管理员', member: '成员' };
    for (const r of rows) {
      const tr = body.insertRow();
      tr.insertCell().textContent = scopeTitle(r.scope);
      tr.insertCell().textContent = [r.card, r.username].filter(Boolean).join(' / ') || '—';
      const d = state.dialogues?.find((x) => x.scope === r.scope);
      const profile = d?.profiles.find((x) => x.id === r.id);
      const cell = tr.insertCell();
      if (profile)
        cell.append(
          control(
            'v' + profile.revision + ' · ' + (profile.running ? '刷新中' : profile.pending + ' 条待处理'),
            () => openProfile(d.key, profile.key),
          ),
        );
      else cell.textContent = '—';
      tr.insertCell().textContent = r.id;
      const access = tr.insertCell();
      const grant = state.personality?.accounts.find((a) => a.scope === r.scope && a.id === r.id);
      if (grant)
        access.append(control('撤销', () => act('personality-revoke', { grant: grant.grant }, '授权已撤销')));
      else if (d?.read && personalityBot() && state.personality?.available && !state.personality.warning)
        access.append(
          control('授权', () =>
            authorizePersonality(
              { group: d.key, id: r.id },
              [scopeTitle(r.scope), r.card || r.username, r.id].filter(Boolean).join(' · '),
            ),
          ),
        );
      else access.textContent = '—';
      for (const v of [role[r.role], r.avatar ? '有' : null, r.count, r.aliases.join('、')])
        tr.insertCell().textContent = v || '—';
    }
    $('memberTable').replaceChildren(table);
  }
  $('members').ontoggle = () => {
    if (state) showMembers();
  };

  return (data) => {
    state = data;
    if (selectedProfile && !data.dialogues.some((d) => d.key === selectedProfile.group && d.read))
      $('memberPanel').close();

    showPersonalityAccess();
    showMembers();
  };
}
