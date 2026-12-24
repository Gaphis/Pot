import { decorate, createLabels } from './dom.js';
import { createClient } from './client.js';
import { connectionPanel } from './connection.js';
import { drawingPanel } from './drawings.js';
import { toolPanel } from './tools.js';
import { memberPanel } from './members.js';
import { archivePanel } from './archive.js';
import { messagePanel } from './messages.js';
import { piLogin } from './pi-login.js';
import { systemPanels } from './panels.js';
import { showScheduledTasks } from './schedules.js';
import { usagePanel } from './usage.js';
import { setupNavigation } from './navigation.js';
import { dashboard } from './dashboard.js';
import { interestPanel } from './interest.js';
import { restartPanel } from './reboot.js';

decorate();
const labels = createLabels();
const client = createClient(update);
const connection = connectionPanel(client, labels);
const globalPanels = [archivePanel(labels,client), piLogin(client), systemPanels(client, labels), interestPanel(client), restartPanel(client)];
const overview = dashboard(labels);
const members = memberPanel(client, labels);
const tools = toolPanel(client,labels);
const pages = {
  tasks: data => showScheduledTasks(data, labels),
  // A compact response may still arrive after navigation. Keep the last
  // complete member view until the pending full poll finishes.
  sessions: data => { if (data.members) { members(data); tools(data); } },
  draw: drawingPanel(client),
  usage: usagePanel(labels),
  messages: messagePanel(client, labels),
};
let latest;
let active = 'overview';

function update(data, init) {
  latest = data;
  labels.refresh(data.dialogues);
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
  if (page === 'sessions') void client.poll();
  pages[page]?.(latest);
  overview(latest);
});
client.start();
