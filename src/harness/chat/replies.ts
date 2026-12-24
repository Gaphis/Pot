import { BridgeError } from '../../bridge/protocol.js';
import { answerSchema, structured } from '../agents.js';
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

type ReplyPorts = Pick<HarnessPorts, 'models' | 'output' | 'schedules' | 'capabilities' | 'voice' | 'onVoiceFallback'>;
export class ChatReplies {
  constructor(
    private readonly ports: ReplyPorts,
    private readonly conversations: Pick<Conversations, 'admit' | 'delivered'>,
    private readonly delegations: Delegations,
    private readonly retrieval: Retrieval,
    private readonly drawing: Pick<DrawingHandler, 'submit'>,
    private readonly timers: Pick<ScheduledReplies, 'handle'>,
  ) {}

  private prepare(turn: SelectedTurn) {
    const { context, last } = turn;
    const { userId } = last;
    context.voiceEnabled = !!this.ports.voice && /^qq:[^:]+:(group|friend):/.test(last.groupId);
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
        const reference =
          access?.referenceKind ??
          (access?.loadReference
            ? 'quote'
            : m.unresolvedQuote || m.attachments.some(isImage)
              ? 'missing'
              : 'none');
        return [{ source, reference }];
      });
    }
  }

  async respond(turn: SelectedTurn, signal: AbortSignal): Promise<Outcome> {
    const { last, context, allowed, suggest, repeated } = turn;
    const { groupId, userId } = last;
    const { models, capabilities, output } = this.ports;
    signal.throwIfAborted();
    if (!allowed()) return 'skipped';
    const live = turn.deferred?.live ?? this.conversations.admit(last, context.triggers);
    const history = turn.deferred?.view ?? live;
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
      const text = segments.map(s => s.type === 'text' ? s.text :
        s.type === 'voice' ? s.transcript ?? '〔语音〕' : '〔附件〕').join(' ');

      const attachments = segments.flatMap((s) => (s.type === 'asset' ? [s.asset] : []));
      if (!receipt?.voiceFallback && segments.some(s => s.type === 'voice'))
        attachments.push({id:'voice',kind:'audio/silk'});
      const delivered = this.conversations.delivered(groupId, live, receipt, text, replyToId, attachments);
      if (delivered) turn.trackReply(delivered);
    };
    const assignment = { message: last, sourceIds, send, allowed };
    const askMain = async (timeline: GateHistory, abort: AbortSignal, followUp = false) => {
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
      const answer = result.answer ?? structured(result.text, answerSchema, true);
      abort.throwIfAborted();
      if (allowed()) suggest(answer.profileHints, result.sourceIds);
      return answer;
    };

    const { name, delegate, eligible, gather } = this.retrieval.plan(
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
    if (answer.acceptLookup && context.lookupOffer) return delegate(name + '查询', answer.text);
    if (answer.schedule) {
      const tool = answer.schedule;
      const sender = context.triggers[tool.source];
      if (
        !context.scheduleEnabled ||
        !this.ports.schedules ||
        !sender ||
        sender.userId !== userId ||
        sender.id !== sourceIds[tool.source]
      )
        throw new BridgeError('CAPABILITY_DENIED', 'Invalid schedule source.');
      const text = await this.timers.handle(sender, tool, context, history, signal, allowed);
      signal.throwIfAborted();
      if (!allowed()) return 'skipped';
      // The host reports the persisted result, never a model's predicted success.
      await send([{ type: 'text', text }], signal, undefined, sender.id);
      return 'replied';
    }
    if (answer.webFetch) {
      if (!eligible(answer.webFetch)) {
        await send(
          [{ type: 'text', text: '这次没法安全地查到公开资料，可以换个公开链接或简短的问题吗？' }],
          signal,
        );
        return 'replied';
      }
      return delegate(
        '联网查询',
        answer.text ||
          (answer.webFetch.url ? '我去读一下你发的网页，核对完回你。' : '我去查一下公开资料，核对完回你。'),
        answer.webFetch,
      );
    }
    if (answer.draw) {
      const { source, mode, prompt } = answer.draw;
      const trigger = context.triggers[source];
      if (
        !context.drawEnabled ||
        !trigger ||
        trigger.id !== sourceIds[source] ||
        !context.drawOptions?.some((o) => o.source === source)
      )
        throw new BridgeError('CAPABILITY_DENIED', 'Invalid drawing source.');
      return this.drawing.submit(
        { groupId, messageId: trigger.id, userId: trigger.userId, prompt },
        turn.access.get(trigger),
        signal,
        trigger.timestamp,
        { ack: answer.text, history: live, mode, trackReply: turn.trackReply },
      );
    }
    const request = answer.request;
    if (request) {
      if (!capabilities || capabilities.supports?.(request.capability) === false)
        throw new BridgeError('CAPABILITY_DENIED', 'No capability runner.');
      return this.delegations.submit(
        {
          ...assignment,
          name: '附件处理',
          acknowledgement: answer.text,
          run: async (abort, progress) => {
            progress('asset');
            const asset = await capabilities.run(groupId, request, abort);
            return [
              { type: 'text', text: '处理好了。' },
              { type: 'asset', asset },
            ];
          },
        },
        signal,
      );
    }
    if (answer.voice && context.voiceEnabled && this.ports.voice) {
      return this.delegations.speak(assignment, this.ports.voice, answer.text, signal, this.ports.onVoiceFallback);
    }
    await send([{ type: 'text', text: answer.text }], signal);
    return 'replied';
  }
}
