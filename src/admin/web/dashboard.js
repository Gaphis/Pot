import { $, element, number, stamp } from './dom.js';

export const roles = {
  main:'主回复',interest:'兴趣门控',web:'联网检索',vision:'图片识别',task:'后台任务',stt:'语音转写',
  detail:'原图补查',draw:'绘图',memory:'成员画像',rag:'检索规划',personality:'人设更新',outbound:'出站检查',
  compact:'门控压缩',mainCompact:'主回复压缩',
};

function recentEntry(entry, labels) {
  const {type, decision} = entry;
  const row = element('div','', 'activityRow ' + type);
  const title = decision ? '兴趣门控' : type === 'user' ? labels.labelText(entry.label || '群友')
    : type === 'bot' ? '机器人' : type === 'error' ? '执行失败' : '系统动态';
  const mark = decision ? 'sliders' : type === 'user' ? 'user' : type === 'bot' ? 'pot' : 'activity';
  const icon = element('span', '', 'eventIcon');
  const svg = document.querySelector('[data-i="' + mark + '"] svg');
  if (svg) icon.append(svg.cloneNode(true));
  const copy = element('div','','activityText');
  copy.append(element('b',title), element('p',type === 'user' || type === 'bot' ? entry.text : labels.labelText(entry.text)));
  row.append(icon, copy, element('time', stamp(entry.time)));
  return row;
}

function decisionRow(entry) {
  const d = entry.decision;
  const row = element('div', '', 'decisionRow');
  const category = d.mode === 'direct' ? '私聊或请求' : d.mode === 'mention' ? '群内点名' : d.mode === 'continuation' ? '延续对话' : '主动接话';
  row.append(
    element('time',stamp(entry.time)),
    element('strong',category),
    element('span',d.reason || '未分类'),
    element('span', d.score == null ? '未评分' : d.score + ' 分 · ' + (d.mode === 'direct' ? '提示线 ' : '门槛 ') + d.threshold),
    element('b', d.reply ? '通过' : '跳过', d.reply ? 'positive' : 'muted'),
  );
  return row;
}

export function dashboard(labels, editRole) {
  let lastRows, lastModels;
  return state => {
    const online = state.phase === 'online';
    const active = !['idle','error'].includes(state.phase);
    const total = state.usage?.today;
    const tokens = total?.totalTokens ?? 0;
    const unknown = total?.calls && total.calls === total.missing;
    $('dailyTotal').textContent = unknown ? '—' : tokens > 999999 ? number.format(+(tokens/10000).toFixed(1)) + ' 万' : number.format(tokens);
    $('dailyTotal').title = unknown ? '未报告用量' : number.format(tokens);
    $('connectLink').firstChild.textContent = active ? '管理连接' : '连接机器人';
    $('manageLink').hidden = !state.official || !state.managed || !(online || state.revocationOnly);
    $('accessLink').hidden = $('manageLink').hidden;
    $('sessionsEmpty').hidden = !$('qqAccess').hidden;
    $('membersEmpty').hidden = !$('members').hidden;
    $('personalityEmpty').hidden = !$('personalityAccess').hidden;
    $('tasksEmpty').hidden = !!state.scheduledTasks?.rows?.length;
    $('liveTag').hidden = !online;
    $('latestHint').textContent = online ? '这里将显示会话消息和机器人回复。' : '连接机器人后，会话动态会显示在这里。';
    const live = state.entries.live;
    const key = JSON.stringify([live,...labels.entries]);
    if (key !== lastRows) {
      lastRows = key;
      $('latestEmpty').hidden = live.length > 0;
      $('latest').replaceChildren(...live.slice(-5).reverse().map(e=>recentEntry(e,labels)));
      const decisions = live.filter(e=>e.decision).reverse();
      $('gateDecisions').replaceChildren(...(decisions.length ? decisions.map(decisionRow) :
        [element('p','还没有门控记录。收到群聊消息后，这里会显示兴趣分与判断结果。','muted')]));
    }
    $('defaultModel').textContent = state.modelReady ? state.model : '模型未就绪';
    $('modelProvider').textContent = state.bridges
      ? '模型桥 · '+state.agentModels?.main?.bridge+'　供应方 · '+state.provider
      : state.piWeb ? '当前提供商 · ' + state.provider + '　保存模型设置后会重启机器人。'
      : '当前实例未启用 Pi 登录页。请使用 start.cmd、start.ps1 或 start.sh 启动以管理模型。';
    const targets = state.agentModels ?? {};
    const modelKey = JSON.stringify([state.piWeb,targets]);
    if (modelKey !== lastModels) {
      lastModels = modelKey;
      const rows = Object.entries(targets);
      $('roleCount').textContent = rows.length + ' 个角色';
      $('roleList').replaceChildren(...(rows.length ? rows.map(([key, target]) => {
        const row = element('div','', 'roleRow');
        const info = element('div','');
        info.append(element('strong',target.model), element('small', [target.bridge,target.provider,target.reasoning].filter(Boolean).join(' · ')));
        const unavailable={recovering:'恢复中',paused:'已暂停',offline:'离线',unconfigured:'未配置或未登录',
          tools:'不支持工具',images:'不支持图片',audio:'不支持音频',drawing:'不支持绘图'};
        row.append(element('b',roles[key] || key),info,
          element('span',target.ready ? '就绪' : unavailable[target.reason] ?? '未就绪', target.ready ? 'positive' : 'muted'));
        if (state.piWeb && editRole && (!target.bridge || target.bridge==='pi')) {
          const edit=element('button','调整','outline');
          edit.setAttribute('aria-label','调整'+(roles[key] || key)+'模型');
          edit.onclick=()=>editRole(key);
          row.append(edit);
        }
        return row;
      }) : [element('p','暂未获取角色分配。','muted')]));
    }
  };
}
