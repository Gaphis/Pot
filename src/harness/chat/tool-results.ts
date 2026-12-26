import { BridgeError } from '../../shared/errors.js';
import type { ContextInput } from '../agents.js';
import type { Segment } from '../contracts.js';
import type { Progress } from '../delegations.js';
import type { ToolHost } from '../tools/host.js';
import type { Invocation, PreparedReply } from '../tools.js';

export function setFeedback(context: ContextInput, name: string, value: unknown) {
  const data=JSON.stringify(value);
  if (!data || Buffer.byteLength(data)>8192) throw new BridgeError('TOOL_RESULT','Invalid tool result.');
  context.toolFeedback={name,data:JSON.parse(data)};
}

// A scheduled turn or an acknowledged follow-up already occupies a worker.
// Run deferred work there without a second receipt or a nested queue wait.
// Only a feedback result (or scoped web evidence) may return to Main.
export async function backgroundTool(
  tool: Invocation<ToolHost>, context: ContextInput, signal: AbortSignal,
  allowed: () => boolean, host: ToolHost, progress: Progress = () => {},
): Promise<PreparedReply | undefined> {
  const result=await tool.invoke({
    groupId:context.triggers[0]!.groupId,triggers:context.triggers,signal,allowed,host,
  });
  switch (result.kind) {
    case 'deliver': return result;
    case 'defer': return {segments:await result.run(signal,progress)};
    case 'feedback': setFeedback(context,tool.name,result.data); return;
    case 'handled':
      if (result.outcome==='observed' && context.web) return;
      throw new BridgeError('TOOL_RESULT','Expected a background tool result.');
  }
}

export function deliveredText(segments: Segment[]) {
  return segments.map(s=>s.type==='text' ? s.text : s.type==='document' ? '〔文件〕' :
    s.type==='voice' ? s.transcript ?? '〔语音〕' : s.type==='image' && s.sticker ? '〔表情包〕' : '〔附件〕').join(' ');
}
