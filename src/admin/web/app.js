import { $, decorate, createLabels, element, stamp } from './dom.js';
import { loginPanel } from './access.js';
import { createClient } from './client.js';
import { connectionPanel } from './connection.js';
import { drawingPanel } from './drawings.js';
import { featurePage } from './features.js';
import { contentPanel } from './content.js';
import { toolPanel } from './tools.js';
import { memberPanel } from './members.js';
import { archivePanel } from './archive.js';
import { messagePanel } from './messages.js';
import { bridgePanel } from './bridges.js';
import { piLogin } from './pi-login.js';
import { systemPanels } from './panels.js';
import { showScheduledTasks } from './schedules.js';
import { usagePanel } from './usage.js';
import { setupNavigation } from './navigation.js';
import { dashboard } from './dashboard.js';
import { interestPanel } from './interest.js';
import { stickerPanel } from './stickers.js';
import { restartPanel } from './reboot.js';

decorate();
const labels = createLabels();
const client = createClient(update);
const connection = connectionPanel(client, labels);
const reboot = restartPanel(client);
const pi = piLogin(client);
const bridges = bridgePanel(client);
const globalPanels = [archivePanel(labels,client), systemPanels(client, labels), interestPanel(client,labels)];
$('runtimePi').onclick = () => $('piOpen').click();
const overview = dashboard(labels, pi.editRole);
const members = memberPanel(client, labels);
const content = contentPanel(client);
const tools = toolPanel(client,labels);
const stickers = stickerPanel(client,labels);
const pages = {
  tasks: data => showScheduledTasks(data, labels,client),
  // A compact response may still arrive after navigation. Keep the last
  // complete member view until the pending full poll finishes.
  sessions: data => { if (data.members) members(data); },
  plugins: featurePage(client,pi,tools,content),
  draw: drawingPanel(client),
  usage: usagePanel(labels),
  messages: messagePanel(client, labels),
};
let latest;
let active = 'overview';

function update(data, init) {
  reboot(data);
  pi(data);
  bridges(data);
  const down = !!data.runtimeOnly;
  document.body.classList.toggle('runtime-down',down);
  $('runtimeNotice').hidden = !down;
  if (down) {
    stickers();
    latest = undefined;
    const runtime = data.runtime;
    $('runtimeTitle').textContent = {
      starting:'正在启动机器人', draining:'正在完成在途任务', saving:'正在保存会话',
      backoff:'机器人已退出，管理台仍在线',
    }[runtime.phase] ?? '机器人暂不可用';
    $('runtimeDetail').textContent = runtime.requiresFullRestart
      ? '管理程序已变化或构建不完整。请确认构建成功后完整重启 Pot。'
      : runtime.retryAt
      ? '将在 ' + stamp(runtime.retryAt) + ' 自动重试。也可以点击右上角的重启按钮。'
      : '请稍候，机器人就绪后将自动恢复显示。';
    $('runtimePi').hidden = !data.piWeb;
    $('runtimeEvents').replaceChildren(...runtime.events.toReversed().map(e=>
      element('p',stamp(e.time)+' · '+e.text)));
    return;
  }
  latest = data;
  labels.refresh(data.dialogues);
  stickers(data,active);
  connection(data, init);
  for (const render of globalPanels) render(data);
  // Mount once, then leave inactive tables and long transcripts alone.
  if (init) {
    for (const render of Object.values(pages)) render(data);
  } else pages[active]?.(data);
  overview(data);
}

setupNavigation(client, page => {
  active = page;
  if (!latest) return;
  stickers(latest,page);
  if (page === 'sessions' || page === 'plugins' || page === 'interest') void client.poll();
  pages[page]?.(latest);
  overview(latest);
}, page => page !== 'models' || pi.leaveRoles());
loginPanel(client.poll);
client.start();
