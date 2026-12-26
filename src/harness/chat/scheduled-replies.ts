import { backgroundTool, deliveredText } from './tool-results.js';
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
  'models' | 'schedules' | 'research' | 'researchAvailable' | 'output' | 'gateOnly' | 'canReply' | 'tools'
>;

export class ScheduledReplies {
  constructor(
    private readonly ports: SchedulePorts,
    private readonly background: Scheduler,
    private readonly history: Pick<Conversations, 'mainFor' | 'delivered'>,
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
      const inputs = tool.action==='create' || tool.action==='update' ? [tool.text, tool.prompt] : [];
      if (inputs.some(value=>value && pagesIn(value).some(url => !includesPage(sender.text,url)))) {
        return { action: tool.action, message: '请在这条消息里直接贴出想要定时查看的公开链接。' };
      }
      const { id: _, ...result } = tasks.invoke(sender, tool);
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
  private async timedAnswer(job: TimedJob, signal: AbortSignal, beginEffect:()=>void):Promise<PreparedReply> {
    const message = messageSchema.parse({
      id: job.id,
      groupId: job.groupId,
      userId: 'requester',
      text: job.prompt ?? job.text,
    });
    const mainHistory = new GateHistory('main');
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
    if (answer.tool) {
      beginEffect();
      const allowed=()=>this.ports.gateOnly?.(job.groupId)===undefined && (this.ports.canReply?.(job.groupId) ?? true);
      const reply=await backgroundTool(answer.tool,context,signal,allowed,{
        phase:'scheduled',
        research:async task=>{
          context.web=this.ports.research && webQuery.safeParse(task.prompt).success &&
            (!task.url || includesPage(message.text,task.url))
            ? await this.ports.research(job.groupId,task,signal,()=>{}) : {status:'blocked',sources:[]};
          return 'observed';
        },
      });
      if (reply) return reply;
      if (!allowed()) throw new BridgeError('QQ_DENIED','Scheduled delivery no longer permitted.');
      answer = await ask();
    }
    if (!answer.text || answer.tool)
      throw new BridgeError('INVALID_MAIN_SCHEMA', 'Invalid scheduled response.');
    return {segments:[{type:'text',text:answer.text}]};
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
    if (job.kind === 'agent') {
      const work = this.background.schedule('direct', groupId, [], async (abort) => {
        check();
        reply = await this.timedAnswer(job, AbortSignal.any([signal, abort]),beginEffect);
        return 'observed';
      });
      const stop = () => this.background.cancel(work.id);
      signal.addEventListener('abort', stop, { once: true });
      try {
        const result = await work.done;
        if (result.state !== 'completed')
          throw new BridgeError(result.error ?? 'CANCELLED', 'Scheduled inference failed.');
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
        ? { replyToId: job.replyTo, sequence: 2 as const }
        : { proactive: true as const };
    const history = this.history.mainFor(groupId);
    const receipt = await this.ports.output.send({ groupId, ...target, sourceIds: [], segments }, signal, () => {
      reply.beforeDelivery?.();
      save(content);
    });
    reply.delivered?.();
    this.history.delivered(groupId, history, receipt, content, target.replyToId,
      segments.flatMap(s=>s.type==='asset' ? [s.asset] : []));
  }
}
