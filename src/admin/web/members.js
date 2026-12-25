import { $, element, control, notice, prettyDate } from './dom.js';

export function memberPanel({ act }, { scopeTitle }) {
  let state;
  let membersByScope, rooms, profiles, grants;
  const memberKey = (scope, id) => scope + '/' + id;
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
      ? '可在上方成员表中按账号授权，或填写当前机器人的用户 OpenID。请核对短 ID，昵称可能重复。'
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
        const member = membersByScope.get(memberKey(a.scope, a.id));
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
  const limit = $('profileLimit');
  let currentLimit;
  limit.oninput = () => {
    $('profileLimitSave').disabled = !limit.value || Number(limit.value) === currentLimit;
  };
  $('profileLimitForm').onsubmit = async (e) => {
    e.preventDefault();
    const next = Number(limit.value);
    if (!state.profileRefresh?.editable || !limit.value || next === currentLimit) return;
    await act('profile-limit', { previous: currentLimit, next }, '群内 @ 刷新上限已保存');
  };
  function showQueue() {
    const q = state.profileRefresh;
    $('profileLimitForm').hidden = !q?.editable;
    if (!q) return;
    const waiting = state.dialogues.flatMap(d => d.profiles ?? []).filter(p => p.pending);
    $('profileQueue').textContent = [
      '按需更新，每 ' + q.hours + ' 小时检查其余增量',
      '今日记忆模型调用 ' + (state.usage?.today?.memory?.calls ?? 0) + ' 次',
      waiting.length + ' 人待处理',
      q.warning,
    ].filter(Boolean).join(' · ');
    if (q.mentionDailyRequests !== currentLimit) {
      currentLimit = q.mentionDailyRequests;
      limit.value = String(q.mentionDailyRequests);
      limit.oninput();
    }
  }

  let selectedProfile;
  function showProgress(data) {
    const q = state.profileRefresh;
    const manual = data.requested.includes('manual');
    const parts = ['上次更新 ' + prettyDate(data.last), '待处理 ' + data.pending + ' 条'];
    if (data.draft) parts.push('分批处理中，已读 ' + (data.draft - data.cursor - 1) + ' 条');
    if (data.running) parts.push('刷新中');
    else if (data.pending) {
      if (manual || data.requested.includes('admin')) parts.push('优先刷新已排队');
      else if (data.requested.includes('hint')) parts.push('已收到自动更新建议');
      if (q.warning) parts.push(q.warning);
      else parts.push(data.due > Date.now() ? '计划 ' + prettyDate(data.due) : '等待调度');
    }
    if (data.error) parts.push(data.error);
    if (data.gap) parts.push('有原话已过期');
    if (data.dirty) parts.push('文件待重建');
    if (data.revision !== selectedProfile.revision) parts.push('已有新版本，请重新读取');
    parts.push('近期话题有效期 ' + q.recentDays + ' 天');
    $('memberInfo').textContent = parts.join(' · ');
    $('refreshProfile').disabled = !data.pending || data.running || (manual && !data.error);
    $('refreshProfile').textContent = data.running ? '刷新中' : manual && !data.error ? '已排队' : '申请刷新';
  }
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
      selectedProfile = { ...payload, revision: data.revision };
      $('memberTitle').textContent =
        scopeTitle(group.slice(0, 12)) + ' · ' + data.name + ' · 画像 v' + data.revision;
      showProgress(data);
      const preferences = data.facts.filter(f => f.basisLabel && f.kind !== 'replyPending');
      $('memberPreferences').replaceChildren(...(preferences.length ? preferences.map(f => {
        const entry = element('div', '', 'preferenceRow');
        entry.append(element('span', f.basisLabel, f.kind === 'replyInferred' ? 'chip inferred' : 'chip'),
          element('b', f.topic), element('span', f.text));
        return entry;
      }) : [element('p','暂无明确要求或足够的反馈。单次反馈只作为候选。','hint')]));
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
            element('b', (f.basisLabel ? '回复偏好 · ' + f.basisLabel :
              f.kind === 'activity' ? '近期话题' : f.kind === 'communication' ? '本人表达习惯' : '长期特征') +
              ' · ' + f.topic),
            element('p', f.text),
            control('纠正', () => {
              const v = prompt('修正本条内容（单行，最多 ' + (f.basisLabel ? 48 : 80) + ' 字）', f.text)?.trim();
              if (v && v !== f.text) submit(v);
            }),
            control('撤销条目', () => {
              if (confirm('立即移除这条画像信息及其历史版本？')) submit(undefined);
            }),
          );
          return row;
        }),
      );
      $('refreshProfile').onclick = async () => {
        if (await act('profile-refresh', payload, '已加入优先刷新队列'))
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
    $('memberPreferences').replaceChildren();
    $('facts').replaceChildren();
  };
  $('botCandidates').onchange = showMembers;
  function showMembers() {
    const rows = state.members?.rows ?? [];
    const warning = state.members?.warning;
    $('members').hidden = !state.official || (!rows.length && !warning);
    const named = rows.filter((r) => r.card || r.username).length;
    $('memberStatus').textContent = '发言者 · ' + rows.length + ' 人 · 已知名称 ' + named + ' 人';
    $('memberHint').textContent = warning || '机器人线索仅供人工核对。确认后把成员短 ID 填入 config/repeat.local.json 的 ignoredMembers，重启后生效。';
    if ($('members').hidden || !$('members').open) return;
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
      '复读排查',
    ]) {
      header.append(element('th', title));
    }
    const body = table.createTBody();
    const role = { owner: '群主', admin: '管理员', member: '成员' };
    for (const r of rows) {
      const d = rooms.get(r.scope);
      const profile = profiles.get(memberKey(r.scope, r.id));
      const nameHint = [r.card,r.username,...r.aliases].some(n=>n && /(?:机器人|自动回复|bot$|\bbot\b)/iu.test(n));
      const hint = r.repeatExcluded ? '已手动排除' : profile?.botCandidate ? '画像提示，待核实' :
        nameHint ? '名称提示，待核实' : '';
      if ($('botCandidates').checked && !hint) continue;
      const tr = body.insertRow();
      const scope = tr.insertCell();
      scope.textContent = scopeTitle(r.scope);
      scope.title = '复读配置中的群标识 ' + r.scope;
      if ($('botCandidates').checked) scope.append(element('code',' ' + r.scope));
      tr.insertCell().textContent = [r.card, r.username].filter(Boolean).join(' / ') || '—';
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
      const grant = grants.get(memberKey(r.scope, r.id));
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
      for (const v of [role[r.role], r.avatar ? '有' : null, r.count, r.aliases.join('、'), hint])
        tr.insertCell().textContent = v || '—';
    }
    $('memberTable').replaceChildren(table);
  }
  $('members').ontoggle = () => {
    if (state) showMembers();
  };

  return (data) => {
    state = data;
    rooms = new Map((data.dialogues ?? []).map(room => [room.scope, room]));
    profiles = new Map();
    for (const room of rooms.values())
      for (const profile of room.profiles ?? []) profiles.set(memberKey(room.scope, profile.id), profile);
    const index = rows => new Map((rows ?? []).map(row => [memberKey(row.scope, row.id), row]));
    membersByScope = index(data.members?.rows);
    grants = index(data.personality?.accounts);
    showQueue();
    if (selectedProfile) {
      const room = data.dialogues.find(d => d.key === selectedProfile.group && d.read);
      const profile = room?.profiles.find(p => p.key === selectedProfile.key);
      if (!profile) $('memberPanel').close();
      else showProgress(profile);
    }

    showPersonalityAccess();
    showMembers();
  };
}
