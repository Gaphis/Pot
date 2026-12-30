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
export function showScheduledTasks(state, { scopeTitle }) {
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
      const kind = row.kind === 'reminder' ? '提醒' : '主 Agent';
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
      return line;
    }),
  );
}
