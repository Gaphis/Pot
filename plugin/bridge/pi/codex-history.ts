import { IdleCache, hour } from '../../../shared/idle-cache.js';
export { TruncatedCompletion } from '../../../shared/bridge-contract.js';
import { createHash, randomBytes } from 'node:crypto';
import type { ModelRequest, ModelResult, ModelTarget } from '../../../shared/bridge-contract.js';

// Keep complete, append-only JSON blocks at the front of a Codex request.
// Only the last user message selects triggers or contains per-turn data.
// Bound the number of items and never split an individual message.
const blockBytes = 6 * 1024;
const maxBlocks = 16;

export function codexHistory(request: ModelRequest) {
  const { historyLayout: layout, content } = request;
  if (!layout || !request.cacheSessionId || request.imageSha256 || request.drawing ||
      !['interest','main'].includes(request.role) || Buffer.byteLength(content) < blockBytes) return;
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

// Compare ordered prefixes in memory. A random, process-local label can
// correlate attempts without exposing the session ID or any prompt content.
export class HistoryPrefixes {
  private readonly previous = new IdleCache<string, { instructions:string; tools:string; headTools:string; blocks:string[];
    sessionTag:string; names:string[]; turn:string }>(24*hour);

  compare(session: string, target: ModelTarget, system: string, tools: ModelRequest['tools'],
      parts: readonly {content: string}[], tailTools=false, phase?:ModelRequest['phase']): ModelResult['historyPrefix'] {
    const instructions = digest(JSON.stringify([target.provider, target.model, target.reasoning, system]));
    const declarations = tools?.length ? digest(JSON.stringify(tools)) : '';
    const headTools = tailTools ? '' : declarations;
    const blocks = parts.slice(0, -1).map(p => digest(p.content));
    const before = this.previous.peek(session);
    const names=Array.isArray(tools) ? tools.map(t=>t.name) : [];
    const turn=digest(parts.at(-1)?.content ?? '');
    const sessionTag=before?.sessionTag ?? randomBytes(6).toString('hex');
    this.previous.set(session,{instructions,tools:declarations,headTools,blocks,turn,names,sessionTag});
    const placement={sessionTag,phase,...(tailTools && {tailTools:true})};
    if (!before) return {blocks:blocks.length,...placement};
    const instructionsChanged = instructions!==before.instructions;
    const toolsChanged = declarations!==before.tools || headTools!==before.headTools;
    let matched = 0;
    if (!instructionsChanged && headTools===before.headTools)
      while (matched < blocks.length && before.blocks[matched]===blocks[matched]) matched++;
    const layoutChanged=!!blocks.length!==!!before.blocks.length;
    const firstDifference=headTools!==before.headTools ? 'headTools' : instructionsChanged ? 'instructions' :
      matched!==blocks.length || matched!==before.blocks.length ? 'history' : toolsChanged ? 'tailTools' :
      before.turn!==turn ? 'turn' : 'same';
    return {blocks:blocks.length, matched, settingsChanged:instructionsChanged || toolsChanged,firstDifference,
      ...(layoutChanged && {layoutChanged}),
      ...(toolsChanged && {added:names.filter(n=>!before.names.includes(n)),removed:before.names.filter(n=>!names.includes(n))}),
      ...(toolsChanged && {toolsChanged,toolPlacement:headTools===before.headTools?'tail' as const:'head' as const}), ...(instructionsChanged && {instructionsChanged}), ...placement};
  }
}
