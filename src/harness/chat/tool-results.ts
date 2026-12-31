import { inlineText } from '../../shared/reply-content.js';
import { BridgeError } from '../../shared/errors.js';
import type { TaskExecution } from '../tasks/api.js';
import type { ContextInput } from '../agents.js';
import type { Segment } from '../contracts.js';
import type { Progress } from '../delegations.js';
import type { ToolHost } from '../tools/host.js';
import type { Invocation, PreparedReply } from '../tools.js';

// Keep every grant used to produce a text answer through review, encoding
// and transport. No check may consume a grant or commit an effect.
export class ReplyChecks {
  private readonly grants:(()=>boolean)[]=[];
  require(valid:()=>boolean) { this.grants.push(valid); }
  valid() {return this.grants.every(check=>check());}
  readonly verify=()=>{
    if (this.grants.some(valid=>!valid()))
      throw new BridgeError('QQ_DENIED','A reply dependency was revoked.');
  };
  text(text:string):PreparedReply {
    this.verify();
    return {segments:[{type:'text',text}],beforeDelivery:this.verify};
  }
}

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
  agents?:import('../tasks/agent.js').TaskAgents,
): Promise<PreparedReply | undefined> {
  const run=(abort:AbortSignal,execution?:TaskExecution)=>executeInWorker(tool,context,abort,allowed,host,progress,execution);
  if (agents && !context.scheduled) return agents.run(tool.name,context.triggers.at(-1)!,signal,run);
  return run(signal);
}

async function executeInWorker(
  tool:Invocation<ToolHost>,context:ContextInput,signal:AbortSignal,
  allowed:()=>boolean,host:ToolHost,progress:Progress,execution?:TaskExecution,
):Promise<PreparedReply|undefined> {
  const result=await tool.invoke({
    groupId:context.triggers[0]!.groupId,triggers:context.triggers,signal,allowed,host,
  });
  switch (result.kind) {
    case 'deliver': return {...result,beforeDelivery:()=>{
      // Let a tool signal its own recoverable expiry before the general
      // check, so a stale sticker can still fall back to permitted text.
      result.beforeDelivery?.();
      if (!allowed() || !tool.active()) throw new BridgeError('QQ_DENIED','Delivery grant revoked.');
    }};
    case 'defer': return {segments:await result.run(signal,progress,execution),beforeDelivery:()=>{
      if (!allowed() || !tool.active() || result.valid?.()===false)
        throw new BridgeError('QQ_DENIED','Background result revoked.');
    }};
    case 'feedback': setFeedback(context,tool.name,result.data); return;
    case 'handled':
      if (result.outcome==='observed' && context.web) return;
      throw new BridgeError('TOOL_RESULT','Expected a background tool result.');
  }
}

export function deliveredText(segments: Segment[]) {
  return segments.map(s=>inlineText(s) ?? (s.type==='document' ? '〔文件〕' :
    s.type==='voice' ? s.transcript ?? '〔语音〕' : s.type==='image' && s.sticker ? '〔表情包〕' : '〔附件〕')).join(' ');
}
