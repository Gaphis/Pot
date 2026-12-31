import { registerRecap,registerForward } from './tools/reading.js';
import { registerVerify } from './tools/verify.js';
import { registerWatch } from './tools/watch.js';
import { registerActivity } from './tools/activity.js';
import { registerTask } from './tools/task.js';
import { registerContext } from './tools/context.js';
import { ToolRegistry } from './tools.js';
import type { ToolHost } from './tools/host.js';
import { registerMention } from './tools/mention.js';
import { registerSchedule } from './tools/schedule.js';
import { registerProfile } from './tools/profile.js';
import { registerTopic } from './tools/topic.js';
import { registerHistory } from './tools/history.js';
import { registerSticker } from './tools/sticker.js';
import { registerVoice } from './tools/voice.js';
import { registerDraw } from './tools/draw.js';
import { registerShareCard } from './tools/share-card.js';
import { registerResearch } from './tools/research.js';
import { registerDocuments } from './tools/document.js';

export type { MainToolRegistry } from './tools/host.js';

export function createMainTools() {
  const tools=new ToolRegistry<ToolHost>();
  registerSchedule(tools);
  registerHistory(tools);
  registerTopic(tools);
  registerRecap(tools);
  registerForward(tools);
  registerVerify(tools);
  registerProfile(tools);
  registerVoice(tools);
  registerMention(tools);
  registerSticker(tools);
  registerDraw(tools);
  registerShareCard(tools);
  registerResearch(tools);
  registerDocuments(tools);
  registerContext(tools);
  registerTask(tools);
  registerWatch(tools);
  registerActivity(tools);
  return tools;
}

export const mainTools=createMainTools();
