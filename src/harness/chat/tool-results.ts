import { BridgeError } from '../../bridge/protocol.js';
import type { ContextInput } from '../agents.js';
import type { Segment } from '../contracts.js';
import type { Progress } from '../delegations.js';
import type { MainActions } from '../main-tools.js';
import type { Invocation } from '../tools.js';

export function setFeedback(context: ContextInput, name: string, value: unknown) {
  const data=JSON.stringify(value);
  if (!data || Buffer.byteLength(data)>8192) throw new BridgeError('TOOL_RESULT','Invalid tool result.');
  context.toolFeedback={name,data:JSON.parse(data)};
}

// A scheduled turn or an acknowledged follow-up already occupies a worker.
// Run deferred work there without a second receipt or a nested queue wait.
// Only a feedback result (or scoped web evidence) may return to Main.
export async function backgroundTool(
  tool: Invocation<MainActions>, context: ContextInput, signal: AbortSignal,
  allowed: () => boolean, actions: Partial<MainActions>, progress: Progress = () => {},
): Promise<Segment[] | undefined> {
  const result=await tool.invoke({
    groupId:context.triggers[0]!.groupId,triggers:context.triggers,signal,allowed,actions,
  });
  switch (result.kind) {
    case 'deliver': return result.segments;
    case 'defer': return result.run(signal,progress);
    case 'feedback': setFeedback(context,tool.name,result.data); return;
    case 'handled':
      if (result.outcome==='observed' && context.web) return;
      throw new BridgeError('TOOL_RESULT','Expected a background tool result.');
  }
}

export function deliveredText(segments: Segment[]) {
  return segments.map(s=>s.type==='text' ? s.text :
    s.type==='voice' ? s.transcript ?? '〔语音〕' : '〔附件〕').join(' ');
}
