import { adminFetch } from './access.js';
import { $, element } from './dom.js';
const scheduledTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});
export function showScheduledTasks(state, { scopeTitle },client) {
  const rooms=state.dialogues??[];
  const panel=$('activityPanel');
  panel.hidden=!state.activities;
  if (!panel.hidden) showActivities(state.activities,rooms,scopeTitle,client);
  activityHistory(panel.hidden?[]:rooms.filter(r=>r.kind==='group' && r.read),scopeTitle);
  const warningNode=$('activityWarning');
  warningNode.textContent=(state.activityWarnings??[]).map(row=>scopeTitle(row.scope)+' · '+row.warning).join(' ');
  warningNode.hidden=!warningNode.textContent;
  if (!warningNode.hidden) panel.open=true;
  const chooser=$('watchRoom');
  const selected=chooser.value;
  const targets=state.watchTargets??rooms;
  const available=targets.filter(room=>room.reply);
  const options=available.map(room=>{
    const option=element('option',room.name||(room.kind==='friend'?'私聊 · '+room.scope:scopeTitle(room.scope)));
    option.value=room.key;
    return option;
  });
  const placeholder=element('option',available.length?'请选择会话':'暂无可回复会话');
  placeholder.value='';
  if (JSON.stringify(Array.from(chooser.options,option=>[option.value,option.textContent]))!==
      JSON.stringify([placeholder,...options].map(option=>[option.value,option.textContent])))
    chooser.replaceChildren(placeholder,...options);
  chooser.value=available.some(room=>room.key===selected)?selected:'';
  $('watchForm').onsubmit=async event=>{
    event.preventDefault();
    const group=chooser.value;
    if (!group || !client) return;
    const settings={group,url:$('watchUrl').value,title:$('watchTitle').value,minutes:Number($('watchMinutes').value)};
    if (await client.act('watch-create',settings,'已创建订阅')) $('watchForm').reset();
  };
  const { rows = [], warning } = state.scheduledTasks ?? {};
  const count = rows.filter((row) => row.due !== null).length;
  $('scheduleCount').textContent =
    '待执行 ' + count + ' · 执行中 ' + rows.filter((row) => row.status === 'running').length;
  $('scheduleNote').textContent =
    warning ||
    (rows.some(row=>row.paused) ? '主模型不可用时会暂停新的推理任务，已授权会话的文字提醒照常发送。' : !state.sending
      ? '等待会话开启回复。'
      : state.official
        ? 'QQ 主动推送可能受限。关闭回复会暂停任务，关闭读取会清除该会话的任务。'
        : '这里只显示当前可回复会话的任务状态。');
  const status = {
    unchanged:'已检查，等待变化',
    waiting: '等待执行',
    needs_confirmation: '已暂停，需原创建者重新指定时间和内容',
    running: '执行中',
    retrying: '发送前暂时失败，等待重试',
    sent: '已发送',
    cancelled: '已停止',
    interrupted: '上次中断',
    failed: '执行失败',
  };
  const expanded=new Set(Array.from($('scheduleRows').querySelectorAll('details[open]'),item=>item.dataset.job));
  $('scheduleRows').replaceChildren(
    ...rows.map((row) => {
      const line = element('div', '', 'drawItem');
      const detail = element('div', '');
      const kind = row.kind === 'watch' ? '订阅 · '+row.title : row.kind === 'reminder' ? '提醒' : '主 Agent';
      detail.append(element('b', kind + ' #' + row.id + ' · ' + scopeTitle(row.group)));
      detail.append(
        element(
          'small',
          (row.paused?'等待主模型恢复 · ':'') + (status[row.status] || '未成功 · ' + row.status) +
            (row.due
              ? (row.status==='retrying'?' · 重试 ':' · 下次 ') + scheduledTime.format(row.due)
              : row.last
                ? ' · ' + scheduledTime.format(row.last)
                : ''),
        ),
      );
      if (row.upcoming?.length) {
        const preview=element('details','','schedulePreview');
        preview.dataset.job=row.id;
        preview.open=expanded.has(row.id);
        const overlaps=row.upcoming.filter(item=>item.count>1);
        preview.append(element('summary','计划时间 · 北京时间'+(overlaps.length?' · 同一分钟有多项任务':'')));
        for (const {at,count} of row.upcoming) {
          const point=element('small',scheduledTime.format(at));
          if (count>1) point.append(element('span','同会话共 '+count+' 项','chip'));
          preview.append(point);
        }
        detail.append(preview);
      }
      line.append(detail);
      if (row.kind==='watch') {
        detail.append(element('small',row.url));
        const room=targets.find(r=>r.scope===row.group);
        if (room && client) {
          const cancel=element('button','取消订阅','outline');
          cancel.type='button';
          cancel.onclick=()=>client.act('watch-cancel',{id:row.id,group:room.key},'已取消订阅');
          line.append(cancel);
        }
      }
      return line;
    }),
  );
}

function showActivities(activities,rooms,scopeTitle,client) {
  const room=$('activityRoom'),kind=$('activityKind'),options=$('activityOptions');
  const previous=room.value;
  const groups=rooms.filter(item=>item.kind==='group' && item.reply);
  const placeholder=element('option','请选择群聊');
  placeholder.value='';
  const choices=groups.map(item=>{
    const option=element('option',item.name||scopeTitle(item.scope));
    option.value=item.key;
    return option;
  });
  if (JSON.stringify(Array.from(room.options,option=>[option.value,option.textContent]))!==
      JSON.stringify([placeholder,...choices].map(option=>[option.value,option.textContent])))
    room.replaceChildren(placeholder,...choices);
  room.value=groups.some(item=>item.key===previous)?previous:'';
  kind.onchange=()=>{
    $('activityChoices').hidden=kind.value!=='poll';
    options.required=kind.value==='poll';
  };
  kind.onchange();
  $('activityForm').onsubmit=async event=>{
    event.preventDefault();
    const spec={kind:kind.value,title:$('activityTitle').value.trim()};
    if (spec.kind==='poll') spec.options=options.value.split('\n').map(value=>value.trim()).filter(Boolean);
    if (await client.act('activity-create',{group:room.value,spec},'已创建群活动')) {
      $('activityTitle').value='';
      options.value='';
    }
  };
  $('activityRows').replaceChildren(...activities.map(item=>activityRow(item,scopeTitle,client)));
}

function activityRow({id,group,scope,detail},scopeTitle,client) {
  const row=element('div','','drawItem');
  const poll=detail.kind==='poll';
  const info=element('div','');
  info.append(element('b',scopeTitle(scope)+' · '+detail.title+' · #'+id));
  info.append(element('small',poll?detail.options.map((label,i)=>(i+1)+'. '+label+'（'+detail.counts[i]+' 票）').join(' · '):
    detail.counts[0]+' 人参加'));
  info.append(element('small',detail.closed?'已结束':(poll?'投票 #'+id+' 1':'接龙 #'+id)+' · 退出 #'+id));
  row.append(info);
  if (!detail.closed) {
    const close=element('button','结束活动','outline');
    close.type='button';
    close.onclick=async()=>{
      if (await client.act('activity-close',{group,id},'已结束活动') && $('activityHistory').open)
        $('activityLatest').click();
    };
    row.append(close);
  }
  return row;
}

let historyRequest;
let historyCursor;
let historyRooms;
function activityHistory(rooms,scopeTitle) {
  const select=$('historyRoom'),panel=$('activityHistory'),rows=$('activityHistoryRows'),older=$('activityOlder');
  const signature=JSON.stringify(rooms.map(r=>[r.key,r.scope,r.name]));
  const reset=()=>{
    historyRequest?.abort();
    rows.replaceChildren();
    historyCursor=undefined;
    older.hidden=true;
  };
  const read=async before=>{
    reset();
    const room=rooms.find(r=>r.key===select.value);
    if (!room || !panel.open) return;
    const request=historyRequest=new AbortController();
    rows.textContent='正在读取…';
    try {
      const response=await adminFetch('/api/activity-history',{
        method:'POST',headers:{'Content-Type':'application/json'},
        signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)]),
        body:JSON.stringify({group:room.key,before}),
      });
      if (!response.ok) throw Error();
      const data=await response.json();
      if (request.signal.aborted) return;
      historyCursor=data.before;
      older.hidden=!historyCursor;
      rows.replaceChildren(...data.items.map(item=>activityRow({...item,scope:room.scope},scopeTitle)));
      if (!data.items.length) rows.textContent='暂无已结束的活动。';
    } catch {if (!request.signal.aborted) rows.textContent='读取失败，请检查群权限或活动存储。';}
  };
  if (signature!==historyRooms) {
    historyRooms=signature;
    const old=select.value;
    select.replaceChildren(...rooms.map(room=>{
      const option=element('option',room.name||scopeTitle(room.scope));
      option.value=room.key;
      return option;
    }));
    if (rooms.some(room=>room.key===old)) select.value=old;
    else select.value=rooms[0]?.key??'';
    void read();
  }
  select.onchange=panel.ontoggle=$('activityLatest').onclick=()=>read();
  older.onclick=()=>read(historyCursor);
}
