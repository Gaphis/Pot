import { mainTools } from '../main-tools.js';
import { randomUUID } from 'node:crypto';
import { toolModel } from '../tools.js';
import { currentTurnId } from '../turn.js';
import type { TaskAgents } from '../tasks/agent.js';
import { userText } from '../../shared/content.js';
import { pinResearch } from './research-binding.js';
import { backgroundTool, deliveredText, ReplyChecks } from './tool-results.js';
import type { MainAnswer } from '../models/output.js';
import type { PreparedReply } from '../tools.js';
import { BridgeError } from '../../shared/errors.js';
import { webQuery } from '../../shared/web-contract.js';
import { answerSchema, structured, type ContextInput } from '../agents.js';
import { messageSchema, type Message } from '../contracts.js';
import type { Conversations } from './conversations.js';
import { GateHistory } from '../gate-history.js';
import { pagesIn, includesPage, researchMode } from './page-targets.js';
import type { HarnessPorts } from '../ports.js';
import type { Scheduler } from '../scheduler.js';
import type { TimedJob } from '../scheduled-tasks.js';
import { spokenTime, type ScheduleFeedback, type ScheduleTool } from '../timing.js';

type SchedulePorts = Pick<
  HarnessPorts,
  'models' | 'schedules' | 'research' | 'bindResearch' | 'researchAvailable' | 'output' | 'gateOnly' | 'canReply' | 'tools'
>;

export class ScheduledReplies {
  constructor(
    private readonly ports: SchedulePorts,
    private readonly background: Scheduler,
    private readonly history: Pick<Conversations, 'mainFor' | 'delivered'>,
    private readonly agents:TaskAgents,
    private readonly policy:import('../tool-policy.js').ToolPolicy,
  ) {}
  // A management request gets exactly one scoped lookup and at most one
  // mutation. No tool arguments or internal keys are appended to chat history.
  async handle(
    sender: Message,
    action: ScheduleTool,
    context: ContextInput,
    history: GateHistory,
    signal: AbortSignal,
    allowed: () => boolean,
  ): Promise<string> {
    const tasks = this.ports.schedules!;
    const check = () => {
      signal.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Schedule access revoked.');
    };
    const follow = async (feedback: ScheduleFeedback, manage = false):Promise<MainAnswer> => {
      check();
      const result = await this.ports.models.ask(
        'main',
        {
          kind: context.kind,
          triggers: context.triggers,
          interest: context.interest,
          mainHistory: history,
          // Preserve conversation-level instructions without replaying
          // any private evidence, image data or original tool grants.
          profileEnabled:context.profileEnabled,
          detailEnabled:context.detailEnabled,
          tools:this.ports.tools,
          scheduleEnabled: manage,
          scheduleFeedback: feedback,
        },
        signal,
      );
      check();
      return result.answer ?? structured(result.text, answerSchema, true);
    };
    const clean = (s: string) => !!s.trim() && !/(?:\/tasks\b|#?[a-f0-9]{10}\b|任务编号|schedule_)/i.test(s);
    const call = (tool: ScheduleTool): ScheduleFeedback => {
      check();
      const text=userText(sender);
      const inputs = tool.action==='create' || tool.action==='update' ? [tool.text, tool.prompt] : [];
      if (inputs.some(value=>value && pagesIn(value).some(url => !includesPage(text,url)))) {
        return { action: tool.action, message: '请在这条消息里直接贴出想要定时查看的公开链接。' };
      }
      const { id: _, ...result } = tasks.invoke({...sender,text}, tool);
      return result;
    };
    if ('id' in action) {
      // Older providers may try a guessed ID. Always look up actual candidates.
      action = { action: 'list', source: action.source, purpose: action.action };
    }
    let feedback = call(action);
    if (feedback.action === 'list') {
      if (!feedback.entries?.length) return feedback.message;
      const manage = !!feedback.purpose && feedback.purpose !== 'list';
      const clarification = '你指的是哪一项？可以告诉我时间或要做的事。';
      try {
        const answer = await follow(feedback, manage);
        if (!answer.tool) return clean(answer.text) ? answer.text : manage ? clarification : feedback.message;
        if (!manage) return clarification;
        if (answer.tool.name!=='schedule_'+feedback.purpose) return clarification;
        await answer.tool.invoke({
          groupId:sender.groupId,triggers:context.triggers,signal,allowed,
          host:{phase:'schedule',commit:async tool=>{
            if (!('id' in tool) || tool.action !== feedback.purpose || tool.source !== action.source ||
                !feedback.entries?.some(row=>row.id===tool.id))
              throw new BridgeError('INVALID_MAIN_SCHEMA','Schedule target not supplied by host.');
            feedback=call(tool);
            return 'observed';
          }},
        });
      } catch {
        check();
        return manage ? clarification : feedback.message;
      }
    }
    // The operation already committed. Failure to phrase the acknowledgement
    // must never re-run it. For very short timers reply before they ring.
    if (!feedback.committed || (feedback.due && feedback.due - Date.now() < 20000)) return feedback.message;
    try {
      const answer = await follow(feedback);
      if (answer.tool || !clean(answer.text)) return feedback.message;
      if (!feedback.due) return answer.text;
      const time = spokenTime(feedback.due, Date.now());
      const phrase = feedback.repeat === '一次' ? time : feedback.repeat + '，下次是' + time;
      if (
        answer.text.split('{{time}}').length !== 2 ||
        /今天|明天|明早|后天|今晚|\d{1,2}[:：]\d{2}/.test(answer.text)
      )
        return feedback.message;
      return answer.text.replace('{{time}}', phrase);
    } catch {
      check();
      return feedback.message;
    }
  }

  // Scheduled turns have no authority to impersonate a new QQ message.
  // Only explicitly scheduled tools can run, followed by a text-only result if needed.
  private async timedAnswer(job: TimedJob, signal: AbortSignal, beginEffect:()=>void,session?:string):Promise<PreparedReply> {
    const message = messageSchema.parse({
      id: job.id,
      groupId: job.groupId,
      userId: 'requester',
      text: job.prompt ?? job.text,
    });
    const mainHistory = new GateHistory('main');
    if (session) mainHistory.cacheSessionId=session;
    mainHistory.append(message);
    const context: ContextInput = {
      kind: 'direct',
      mainHistory,
      triggers: [message],
      tools:this.ports.tools,
      scheduled: true,
      ...(this.ports.research && researchMode([message],this.ports.researchAvailable)),
    };
    const ask = async ():Promise<MainAnswer> => {
      signal.throwIfAborted();
      const result = await this.ports.models.ask('main', context, signal);
      return result.answer ?? structured(result.text, answerSchema, true);
    };
    let answer = await ask();
    const checks=new ReplyChecks();
    if (answer.tool) {
      const invocation=answer.tool;
      checks.require(invocation.active);
      beginEffect();
      const allowed=()=>this.ports.gateOnly?.(job.groupId)===undefined && (this.ports.canReply?.(job.groupId) ?? true);
      const reply=await backgroundTool(answer.tool,context,signal,allowed,{
        phase:'scheduled',
        research:async task=>{
          if (this.ports.research && webQuery.safeParse(task.prompt).success &&
              (!task.url || includesPage(message.text,task.url))) {
            const pin=pinResearch(this.ports,this.policy,job.groupId,!!task.url,()=>allowed() && invocation.active());
            checks.require(pin.valid);
            checks.verify();
            context.web=await this.ports.research(job.groupId,task,signal,()=>{},pin.binding);
          } else context.web={status:'blocked',sources:[]};
          return 'observed';
        },
      });
      if (reply) return reply;
      if (!allowed()) throw new BridgeError('QQ_DENIED','Scheduled delivery no longer permitted.');
      checks.verify();
      answer = await ask();
    }
    if (!answer.text || answer.tool)
      throw new BridgeError('INVALID_MAIN_SCHEMA', 'Invalid scheduled response.');
    return checks.text(answer.text);
  }

  async run(job: TimedJob, signal: AbortSignal, save: (text: string) => void, beginEffect:()=>void=()=>{}) {
    const { groupId } = job;
    const check = () => {
      signal.throwIfAborted();
      if (this.ports.gateOnly?.(groupId) !== undefined || !(this.ports.canReply?.(groupId) ?? true))
        throw new BridgeError('QQ_DENIED', 'Scheduled delivery no longer permitted.');
    };
    check();
    let reply:PreparedReply = {segments:[{type:'text',text:job.text}]};
    if (job.watch) {
      const watch=job.watch;
      const binding=this.ports.bindResearch?.(randomUUID(),true);
      const registry=this.ports.tools??mainTools;
      const message=messageSchema.parse({groupId,id:job.id,userId:'console',text:job.text});
      const input:ContextInput={kind:'direct',scheduled:true,triggers:[message]};
      const tools=registry.resolve(input,this.policy,()=>toolModel(this.ports.models),true);
      if (!binding?.tools || !binding.valid() || !tools.has('page_watch'))
        throw new BridgeError('DISABLED','Subscription service not available.');
      const invocation=tools.bind({name:'page_watch',arguments:{url:watch.url}});
      const allowed=()=>binding.valid() && invocation.active() && this.ports.canReply?.(groupId)!==false;
      const result=await invocation.invoke({groupId,triggers:[message],signal,allowed,
        host:{phase:'watch',fetch:binding.tools.fetch}});
      check();
      if (result.kind!=='feedback' || typeof result.data!=='string' || !allowed())
        throw new BridgeError('QQ_DENIED','Subscription revoked.');
      const digest=result.data;
      if (watch.baseline===digest) return;
      if (!watch.baseline) {watch.save(digest);return;}
      reply={segments:[{type:'text',text:'网页内容有更新 · '+job.text}],beforeDelivery:()=>{
        if (!allowed()) throw new BridgeError('QQ_DENIED','Subscription revoked.');
      }};
      // Claim the new baseline before attempting the only delivery.
      beginEffect();
      watch.save(digest);
    }
    if (job.kind === 'agent') {
      // The public task result carries a code only. Preserve the sanitized
      // provider classification locally for the schedule retry decision.
      let failure:BridgeError|undefined;
      const work = this.background.schedule('direct', groupId, [], async (abort) => {
        check();
        // Timers are scoped by their persisted job ID, never an artificial
        // shared chat user, even when recurring executions opt into reuse.
        reply=await this.agents.run('schedule_create',{groupId,userId:job.id},AbortSignal.any([signal,abort]),
          (active,execution)=>this.timedAnswer(job,active,beginEffect,execution?.session))
          .catch(error=>{
            if (error instanceof BridgeError) failure=error;
            throw error;
          });
        return 'observed';
      },{turnId:currentTurnId()});
      const stop = () => this.background.cancel(work.id);
      signal.addEventListener('abort', stop, { once: true });
      try {
        const result = await work.done;
        if (result.state !== 'completed') {
          // A room purge may cancel the background slot while the timer
          // still owns this occurrence. Only the timer can retry it, and
          // only before any external operation or delivery has started.
          signal.throwIfAborted();
          const code=result.state==='cancelled' ? 'BUSY' : result.error ?? 'TASK_FAILED';
          throw new BridgeError(code, 'Scheduled inference failed.', undefined, failure?.code===code ? failure.transport : undefined);
        }
      } finally {
        signal.removeEventListener('abort', stop);
      }
    }
    check();
    const {segments}=reply;
    const content = deliveredText(segments);
    if (!content.trim()) throw new BridgeError('TOOL_RESULT','Empty scheduled delivery.');
    const target =
      job.replyTo && job.expires && Date.now() < job.expires
        ? { replyToId: job.replyTo, sequence: 2 as const, passiveDeadline:job.expires }
        : { proactive: true as const };
    const history = this.history.mainFor(groupId);
    const receipt = await this.ports.output.send({ groupId, ...target, sourceIds: [], segments }, signal, () => {
      check();
      reply.beforeDelivery?.();
    },()=>save(content));
    reply.delivered?.();
    this.history.delivered(groupId, history, receipt, content, target.replyToId,
      segments.flatMap(s=>s.type==='asset' ? [s.asset] : []));
  }
}
