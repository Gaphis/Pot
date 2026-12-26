import { prepareReply } from './capabilities.js';
import { acceptsDocuments } from '../documents/store.js';
import { LookupUpdates } from './lookup-updates.js';
import { deliveredText, setFeedback } from './tool-results.js';
import { BridgeError } from '../../shared/errors.js';
import { channelFor } from '../../shared/channel.js';
import { readMainAnswer, type MainAnswer } from '../models/output.js';
import type { ChatHost } from '../tools/host.js';
import type { Segment } from '../contracts.js';
import type { Conversations } from './conversations.js';
import type { Delegations } from '../delegations.js';
import type { DrawingHandler } from './drawing-handler.js';
import type { GateHistory } from '../gate-history.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import type { Retrieval } from './retrieval.js';
import type { ScheduledReplies } from './scheduled-replies.js';
import type { Outcome } from '../scheduler.js';
import { addressed, notifyUnavailable } from './model-failure.js';

// QQ's passive reply ID and visible quotation index are different. Only
// resolve an index from a message that survived this turn's gate selection.
function quoteFor(turn:SelectedTurn, selectedId?:string, sequence?:1|2) {
  if (sequence===2) return;
  const {last, context:{triggers,kind}, decision, access}=turn;
  const target=selectedId ? triggers.find(m=>m.id===selectedId) : last;
  if (!target || target.isSelf || target.groupId!==last.groupId) return;
  const scope=channelFor(target.groupId).scopeKind;
  if (scope==='private' || target.scopeKind==='private') return;
  if (scope==='unknown') return sequence===1 ? access.get(target)?.reference : undefined;
  const directed=selectedId || target.mentionedBot || target.explicit || target.replyToId || target.unresolvedQuote ||
    decision.focus?.length || decision.continueFrom || ['直接请求','被点名','延续对话','群聊问句'].includes(decision.reason ?? '');
  if (!directed && kind!=='direct' && sequence!==1) return;
  if (!selectedId && kind==='direct') {
    // A quick supplement can follow the actual @ or quoted question.
    const candidates=triggers.filter((m,i)=>m.userId===target.userId && !m.isSelf &&
      (!decision.focus?.length || decision.focus.includes(i)));
    const question=candidates.findLast(m=>m.mentionedBot || m.replyToId || m.unresolvedQuote) ?? candidates.at(-1);
    if (question) return access.get(question)?.reference;
  }
  return access.get(target)?.reference;
}

type ReplyPorts = Pick<HarnessPorts, 'models' | 'output' | 'notifyModelUnavailable' | 'readCard' | 'researchAvailable' | 'schedules' | 'tools' | 'stickers' | 'voice' | 'onVoiceFallback' | 'documents'>;
export class ChatReplies {
  constructor(
    private readonly ports: ReplyPorts,
    private readonly conversations: Pick<Conversations, 'admit' | 'delivered'>,
    private readonly delegations: Delegations,
    private readonly retrieval: Retrieval,
    private readonly drawing: Pick<DrawingHandler, 'submit' | 'queues'>,
    private readonly timers: Pick<ScheduledReplies, 'handle'>,
  ) {}

  async respond(turn: SelectedTurn, signal: AbortSignal): Promise<Outcome> {
    const { last, context, allowed, suggest, repeated } = turn;
    const { groupId } = last;
    const { models, output } = this.ports;
    signal.throwIfAborted();
    if (!allowed()) return 'skipped';
    const live = turn.deferred?.live ?? this.conversations.admit(last, context.triggers);
    const history = turn.deferred ? live.resume(turn.deferred.view) : live;
    prepareReply(turn,this.ports,this.delegations,this.drawing.queues);
    const sourceIds = context.triggers.map((m) => m.id);
    const updates=new LookupUpdates(context.triggers);
    if (this.ports.documents && (context.triggers.some(m=>m.explicit || m.mentionedBot) || context.interest?.mode==='direct') &&
        context.triggers.every(m=>m.userId===last.userId && acceptsDocuments(m)) &&
        context.triggers.some(m=>/[^@\s]/u.test(m.text.replace(/〔[^〔〕]*〕/gu,'')))) {
      context.documentEnabled=true;
      context.documentOptions=this.ports.documents.options(last,context.triggers);
    }
    const send = async (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2, selectedId?:string, beforeDelivery?:()=>void) => {
      abort.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
      const replyToId=selectedId ?? last.id;
      const reference=quoteFor(turn,selectedId,sequence);
      const receipt = await output.send(
        {
          groupId,
          replyToId,
          sourceIds: replyToId === last.id ? [...sourceIds,...updates.ids] : [replyToId],
          segments,
          ...(sequence && {sequence}),
          ...(reference && {reference}),
        },
        abort,beforeDelivery,
      );
      const text = deliveredText(segments);
      if (receipt?.id && segments[0]?.type==='document') this.ports.documents?.confirm(segments[0],receipt.id);

      const attachments = segments.flatMap((s) => (s.type === 'asset' ? [s.asset] : []));
      for (const s of segments) if (s.type==='image' && s.sticker)
        attachments.push({id:s.sticker.digest,kind:'image',description:s.sticker.description});
      if (!receipt?.voiceFallback && segments.some(s => s.type === 'voice'))
        attachments.push({id:'voice',kind:'audio/silk'});
      const delivered = this.conversations.delivered(groupId, live, receipt, text, replyToId, attachments);
      if (delivered) turn.trackReply(delivered);
    };
    const assignment = { message: last, sourceIds, send, allowed };
    const askMain = async (timeline: GateHistory, abort: AbortSignal, followUp = false, textOnly = false):Promise<MainAnswer> => {
      abort.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
      // Re-read the scoped inventory after waiting for image or memory work.
      const stickers=this.ports.stickers;
      const notes=followUp && updates.notes.length ? [...updates.notes] : undefined;
      if (notes) textOnly=true;
      const stickerEnabled=!textOnly && !context.toolFeedback && !context.web && !!stickers?.available(groupId);
      const result = await models.ask(
        'main',
        {
          ...context,
          stickerEnabled,
          stickerMoods:stickerEnabled ? stickers?.moods?.(groupId) : undefined,
          // A targeted read returns its own fresh, scoped communication guide.
          ...(context.toolFeedback?.name==='profile_read' && {profile:undefined}),
          recent: [],
          mainHistory: timeline,
          followUp,
          textOnly,
          lookupSupplements:notes,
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
      if (result.offeredTools?.includes('reply_sticker')) stickers?.record?.('offered');
      if (answer.tool?.name==='reply_sticker') stickers?.record?.('selected');
      abort.throwIfAborted();
      if (allowed() && context.toolFeedback?.name!=='profile_read' && context.toolFeedback?.name!=='document_read')
        suggest(answer.profileHints, result.sourceIds);
      return answer;
    };

    const { name, delegate, eligible, gather, lookupHost } = this.retrieval.plan(
      turn,
      { history, send, ask: askMain, updates },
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
    let answer:MainAnswer;
    turn.inference?.(true);
    try{answer=await askMain(history, signal);}
    catch(error){
      turn.inference?.(false);
      await notifyUnavailable(this.ports.notifyModelUnavailable,last,error,signal,
        !context.triggers.every(m=>repeated(m)) && addressed(context.triggers,turn.decision.reason));
      throw error;
    }
    turn.inference?.(false);
    if (!allowed() || context.triggers.every((m) => repeated(m))) return 'skipped';
    if (answer.silent) return 'skipped';
    if (answer.defer) {
      if (turn.waitForMore?.()) return 'deferred';
      await send([{type:'text',text:'可以再说具体一点吗？'}],signal);
      return 'replied';
    }
    const invocation=answer.tool;
    if (!invocation) {
      await send([{type:'text',text:answer.text}], signal);
      return 'replied';
    }
    const active=()=>allowed() && invocation.active();
    const host: ChatHost = {
      phase:'initial',...lookupHost(()=>history.fork(context.triggers)),
      sourceIds,history,live,send,active,eligible,delegate,offer:name,
      stickers:this.ports.stickers,
      documents:this.ports.documents,
      voice:this.ports.voice,onVoiceFallback:this.ports.onVoiceFallback,
      submitDrawing:this.drawing.submit.bind(this.drawing),
      schedule:this.ports.schedules && this.timers.handle.bind(this.timers),
      speak:this.delegations.speak.bind(this.delegations),
    };
    const result=await invocation.invoke({groupId,triggers:context.triggers,allowed,signal,host});
    if (result.kind==='handled') return result.outcome;
    if (result.kind==='defer') return this.delegations.submit({
      ...assignment,...result,allowed:active,updates:result.acceptUpdates ? updates : undefined,
    },signal);
    if (result.kind==='feedback') {
      setFeedback(context,invocation.name,result.data);
      const final=await askMain(history,signal,true);
      if (final.tool || !final.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected a final reply.');
      await send([{type:'text',text:final.text}],signal);
    } else {
      await send(result.segments,signal,undefined,undefined,result.beforeDelivery);
      result.delivered?.();
    }
    return 'replied';
  }
}
