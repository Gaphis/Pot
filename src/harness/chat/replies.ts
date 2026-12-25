import { deliveredText, setFeedback } from './tool-results.js';
import { BridgeError } from '../../bridge/protocol.js';
import { readMainAnswer, type MainAnswer } from '../models/output.js';
import type { MainActions } from '../main-tools.js';
import type { Segment } from '../contracts.js';
import type { Conversations } from './conversations.js';
import type { Delegations } from '../delegations.js';
import type { DrawingHandler } from './drawing-handler.js';
import type { GateHistory } from '../gate-history.js';
import { isImage } from '../image-query.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import type { Retrieval } from './retrieval.js';
import type { ScheduledReplies } from './scheduled-replies.js';
import type { Outcome } from '../scheduler.js';

type ReplyPorts = Pick<HarnessPorts, 'models' | 'output' | 'readCard' | 'researchAvailable' | 'schedules' | 'tools' | 'voice' | 'onVoiceFallback'>;
export class ChatReplies {
  constructor(
    private readonly ports: ReplyPorts,
    private readonly conversations: Pick<Conversations, 'admit' | 'delivered'>,
    private readonly delegations: Delegations,
    private readonly retrieval: Retrieval,
    private readonly drawing: Pick<DrawingHandler, 'submit' | 'queues'>,
    private readonly timers: Pick<ScheduledReplies, 'handle'>,
  ) {}

  private prepare(turn: SelectedTurn) {
    const { context, last } = turn;
    const { userId } = last;
    context.tools = this.ports.tools;
    context.shareEnabled = !!this.ports.readCard && this.ports.researchAvailable?.(true)!==false;
    context.voiceEnabled = !!this.ports.voice && this.ports.voice.available?.() !== false && /^qq:[^:]+:(group|friend):/.test(last.groupId);
    context.scheduleEnabled =
      context.scheduleEnabled &&
      context.triggers.every(
        (m) =>
          !m.isSelf &&
          m.userId === userId &&
          !m.clipped &&
          m.text.trim() &&
          !['@', '〔引用消息〕', '〔聊天记录〕', '〔合并转发〕'].includes(m.text.trim()),
      );
    const pending = this.delegations.current(last);
    if (pending.length) context.pendingTasks = pending;
    if (context.drawEnabled) {
      context.drawOptions = context.triggers.flatMap((m, source) => {
        if (
          m.clipped ||
          m.isSelf ||
          !m.text.trim() ||
          ['@', '〔引用消息〕', '〔聊天记录〕'].includes(m.text.trim())
        )
          return [];
        const access = turn.access.get(m);
        if (this.drawing.queues.defaultModel && !access?.registered()) return [];
        const reference =
          access?.referenceKind ??
          (access?.loadReference
            ? 'quote'
            : m.unresolvedQuote || m.attachments.some(isImage)
              ? 'missing'
              : 'none');
        if ((reference==='current' || reference==='quote') && !this.drawing.queues.defaultAcceptsReference) {
          context.unsupportedEdits ??= [];
          context.unsupportedEdits.push(source);
          return [];
        }
        return [{ source, reference }];
      });
    }
  }

  async respond(turn: SelectedTurn, signal: AbortSignal): Promise<Outcome> {
    const { last, context, allowed, suggest, repeated } = turn;
    const { groupId, userId } = last;
    const { models, output } = this.ports;
    signal.throwIfAborted();
    if (!allowed()) return 'skipped';
    const live = turn.deferred?.live ?? this.conversations.admit(last, context.triggers);
    const history = turn.deferred ? live.resume(turn.deferred.view) : live;
    this.prepare(turn);
    const sourceIds = context.triggers.map((m) => m.id);
    const reference = turn.access.get(last)?.reference;
    const send = async (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2, replyToId = last.id) => {
      abort.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
      const receipt = await output.send(
        {
          groupId,
          replyToId,
          sourceIds: replyToId === last.id ? sourceIds : [replyToId],
          segments,
          ...(sequence && { sequence, reference: sequence === 1 ? reference : undefined }),
        },
        abort,
      );
      const text = deliveredText(segments);

      const attachments = segments.flatMap((s) => (s.type === 'asset' ? [s.asset] : []));
      if (!receipt?.voiceFallback && segments.some(s => s.type === 'voice'))
        attachments.push({id:'voice',kind:'audio/silk'});
      const delivered = this.conversations.delivered(groupId, live, receipt, text, replyToId, attachments);
      if (delivered) turn.trackReply(delivered);
    };
    const assignment = { message: last, sourceIds, send, allowed };
    const askMain = async (timeline: GateHistory, abort: AbortSignal, followUp = false):Promise<MainAnswer> => {
      abort.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
      const result = await models.ask(
        'main',
        {
          ...context,
          recent: [],
          mainHistory: timeline,
          followUp,
          ...(followUp && {
            scheduleEnabled: false,
            drawEnabled: false,
            drawOptions: undefined,
            pendingTasks: undefined,
            lookupOffer: undefined,
          }),
        },
        abort,
      );
      const answer = result.answer ?? readMainAnswer(result.text,{...context,followUp});
      abort.throwIfAborted();
      if (allowed()) suggest(answer.profileHints, result.sourceIds);
      return answer;
    };

    const { name, delegate, eligible, gather, historyTool, cardTool } = this.retrieval.plan(
      turn,
      { history, send, ask: askMain },
      signal,
    );
    if (name && context.interest?.mode === 'direct' && context.interest.lowInterest) {
      // Ask Main before acknowledging a lookup the gate suggested on a low-interest request.
      context.lookupOffer = name;
    } else if (name) {
      return delegate(name + '查询', '我去翻一下' + name + '，看完回你。');
    } else {
      await gather(signal);
    }
    const answer = await askMain(history, signal);
    if (!allowed() || context.triggers.every((m) => repeated(m))) return 'skipped';
    if (answer.silent) return 'skipped';
    const invocation=answer.tool;
    if (!invocation) {
      await send([{type:'text',text:answer.text}], signal);
      return 'replied';
    }
    const active=()=>allowed() && invocation.active();
    const actions: Partial<MainActions> = {
      history:historyTool,
      card:cardTool,
      lookup:ack=>delegate(name+'查询',ack),
      schedule:async tool=>{
        const sender=context.triggers[tool.source];
        if (!context.scheduleEnabled || !this.ports.schedules || !sender ||
            sender.userId!==userId || sender.id!==sourceIds[tool.source])
          throw new BridgeError('CAPABILITY_DENIED','Invalid schedule source.');
        const text=await this.timers.handle(sender,tool,context,history,signal,allowed);
        await send([{type:'text',text}],signal,undefined,sender.id);
        return 'replied';
      },
      research:async (task,ack)=>{
        if (!eligible(task)) {
          await send([{type:'text',text:'这次没法安全地查到公开资料，可以换个公开链接或简短的问题吗？'}],signal);
          return 'replied';
        }
        return delegate('联网查询',ack ?? (task.url ? '我去读一下你发的网页，核对完回你。' : '我去查一下公开资料，核对完回你。'),task);
      },
      draw:async ({source,mode,prompt,acknowledgement})=>{
        const trigger=context.triggers[source];
        if (!trigger || trigger.id!==sourceIds[source]) throw new BridgeError('CAPABILITY_DENIED','Invalid drawing source.');
        return this.drawing.submit(
          {groupId,messageId:trigger.id,userId:trigger.userId,prompt},turn.access.get(trigger),
          signal,trigger.timestamp,{ack:acknowledgement,history:live,mode,trackReply:turn.trackReply},
        );
      },
      voice:text=>this.delegations.speak({...assignment,allowed:active},this.ports.voice!,text,signal,this.ports.onVoiceFallback),
    };
    const result=await invocation.invoke({groupId,triggers:context.triggers,allowed,signal,actions});
    if (result.kind==='handled') return result.outcome;
    if (result.kind==='defer') return this.delegations.submit({
      ...assignment,...result,allowed:active,
    },signal);
    if (result.kind==='feedback') {
      setFeedback(context,invocation.name,result.data);
      const final=await askMain(history,signal,true);
      if (final.tool || !final.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected a final reply.');
      await send([{type:'text',text:final.text}],signal);
    } else await send(result.segments,signal);
    return 'replied';
  }
}
