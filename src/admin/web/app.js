import { decorate, createLabels } from './dom.js';
import { createClient } from './client.js';
import { connectionPanel } from './connection.js';
import { drawingPanel } from './drawings.js';
import { memberPanel } from './members.js';
import { messagePanel } from './messages.js';
import { piLogin } from './pi-login.js';
import { systemPanels } from './panels.js';
import { showScheduledTasks } from './schedules.js';
import { usagePanel } from './usage.js';

decorate();
const labels = createLabels();
const client = createClient((data, init) => {
  labels.refresh(data.dialogues);
  for (const render of panels) render(data, init);
});
const panels = [
  piLogin(client),
  (data) => showScheduledTasks(data, labels),
  memberPanel(client, labels),
  drawingPanel(client),
  usagePanel(labels),
  connectionPanel(client, labels),
  systemPanels(client, labels),
  messagePanel(client, labels),
];
client.start();
