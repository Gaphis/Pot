import { z } from 'zod';
import { ToolRegistry, invalidTool } from './tools.js';
import { handled, type ToolHost } from './tools/host.js';
import { registerSchedule } from './tools/schedule.js';
import { registerProfile } from './tools/profile.js';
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
  registerProfile(tools);
  registerVoice(tools);
  registerSticker(tools);
  registerDraw(tools);
  registerShareCard(tools);
  registerResearch(tools);
  registerDocuments(tools);
  // Only the gate can bind a trusted image plan or scoped memory read.
  for (const name of ['inspect_image','recall_memory'] as const) tools.register({
    name,title:name==='inspect_image' ? '原图补查' : '查阅记忆',
    description:name==='inspect_image' ? '核对当前会话原图' : '读取当前会话记忆',
    internal:true,schema:z.strictObject({}),
    execute:(_,ctx)=>{
      if (ctx.host?.phase!=='internal') invalidTool();
      return handled(ctx.host.run());
    },
  });
  return tools;
}

export const mainTools=createMainTools();
