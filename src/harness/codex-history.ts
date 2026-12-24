import { createHash } from 'node:crypto';
import type { ModelRequest, ModelResult, ModelTarget } from './contracts.js';

// Keep complete, append-only JSON blocks at the front of a Codex request.
// Only the last user message selects triggers or contains per-turn data.
// Bound the number of items and never split an individual message.
const blockBytes = 6 * 1024;
const maxBlocks = 16;

export function codexHistory(request: ModelRequest) {
  const { historyLayout: layout, content } = request;
  if (!layout || !request.cacheSessionId || request.imageSha256 || request.drawing ||
      !['interest','main','mention'].includes(request.role) || Buffer.byteLength(content) < blockBytes) return;
  const { past, linked } = layout;
  const { messages, historySummary, ...turn } = JSON.parse(content);
  if (!Array.isArray(messages) || !Array.isArray(turn.triggerIds) ||
      linked < 0 || linked >= past || past >= messages.length) return;

  const chunks: string[] = [];
  let from = linked;
  let size = 0;
  for (let i = from; i < past && chunks.length < maxBlocks; i++) {
    size += Buffer.byteLength(JSON.stringify(messages[i])) + 1;
    if (size < blockBytes) continue;
    chunks.push(JSON.stringify({
      historySummary: chunks.length ? undefined : historySummary,
      messages: messages.slice(from, i + 1),
    }));
    from = i + 1;
    size = 0;
  }
  if (!chunks.length) return;

  chunks.push(JSON.stringify({
    linkedHistory: linked ? messages.slice(0, linked) : undefined,
    messages: messages.slice(from), ...turn,
  }));
  return chunks.map(content => ({ role: 'user' as const, content }));
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

// Keep only short-lived digests in this process, never the prompts or
// identifiers in usage data. Compare complete leading blocks, not set overlap.
export class HistoryPrefixes {
  private readonly previous = new Map<string, { settings: string; blocks: string[] }>();

  compare(session: string, target: ModelTarget, system: string, tools: ModelRequest['scheduleTools'],
      parts: {content: string}[], voiceTool?:true): ModelResult['historyPrefix'] {
    const settings = digest(JSON.stringify([target.provider, target.model, target.reasoning, system, tools, voiceTool]));
    const blocks = parts.slice(0, -1).map(p => digest(p.content));
    const before = this.previous.get(session);
    this.previous.delete(session);
    this.previous.set(session, {settings, blocks});
    if (this.previous.size > 256) this.previous.delete(this.previous.keys().next().value!);
    if (!before) return {blocks:blocks.length};
    const settingsChanged = settings !== before.settings;
    let matched = 0;
    while (!settingsChanged && matched < blocks.length && before.blocks[matched] === blocks[matched]) matched++;
    return {blocks:blocks.length, matched, settingsChanged};
  }
}
