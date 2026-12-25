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
    (!state.sending
      ? '等待会话开启回复。'
      : state.official
        ? 'QQ 主动推送可能受限。关闭回复会暂停任务，关闭读取会清除该会话的任务。'
        : '这里只显示当前可回复会话的任务状态。');
  const status = {
    waiting: '等待执行',
    running: '执行中',
    retrying: '发送前暂时失败，等待重试',
    sent: '已发送',
    cancelled: '已停止',
    interrupted: '上次中断',
    failed: '执行失败',
  };
  $('scheduleRows').replaceChildren(
    ...rows.map((row) => {
      const line = element('div', '', 'drawItem');
      const detail = element('div', '');
      const kind = row.kind === 'reminder' ? '提醒' : '主 Agent';
      detail.append(element('b', kind + ' #' + row.id + ' · ' + scopeTitle(row.group)));
      detail.append(
        element(
          'small',
          (status[row.status] || '未成功 · ' + row.status) +
            (row.due
              ? ' · 下次 ' + scheduledTime.format(row.due)
              : row.last
                ? ' · ' + scheduledTime.format(row.last)
                : ''),
        ),
      );
      line.append(detail);
      return line;
    }),
  );
}
