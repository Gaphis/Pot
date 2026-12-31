import { mainTools } from '../main-tools.js';
import { taskKey } from '../tasks/api.js';
import { taskPageSize } from '../tasks/ledger.js';
import { captureContext } from '../tasks/dependencies.js';
import { resultTarget } from '../qq-reply.js';
import { prepareReply } from './capabilities.js';
import { LookupUpdates } from './lookup-updates.js';
import { deliveredText, setFeedback } from './tool-results.js';
import { hasUserText } from '../../shared/content.js';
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
  const {last, context:{triggers,kind}, decision, access}=turn;
  const target=selectedId ? triggers.find(m=>m.id===selectedId) : last;
  if (!target || target.isSelf || target.groupId!==last.groupId) return;
  const scope=channelFor(target.groupId).scopeKind;
  if (scope==='private' && !target.groupId.startsWith('qq:')) return;
  if (scope==='unknown') return sequence===1 ? access.get(target)?.reference : undefined;
  const directed=selectedId || target.mentionedBot || target.explicit || target.replyToId || target.unresolvedQuote ||
    decision.focus?.length || decision.continueFrom || ['直接请求','被点名','延续对话','群聊问句'].includes(decision.reason ?? '');
  if (!directed && kind!=='direct' && !sequence) return;
  if (!selectedId && kind==='direct') {
    // A quick supplement can follow the actual @ or quoted question.
    const candidates=triggers.filter((m,i)=>m.userId===target.userId && !m.isSelf &&
      (!decision.focus?.length || decision.focus.includes(i)));
    const question=candidates.findLast(m=>m.mentionedBot || m.replyToId || m.unresolvedQuote) ?? candidates.at(-1);
    if (question) return access.get(question)?.reference;
  }
  return access.get(target)?.reference;
}

type ReplyPorts = Pick<HarnessPorts, 'onSilent'|'onTurnNote' | 'models' | 'output' | 'notifyModelUnavailable' | 'readCard' | 'cardAvailable' | 'researchAvailable' | 'schedules' | 'tools' | 'stickers' | 'canSendMedia' | 'voice' | 'onVoiceFallback' | 'documents'|'activities'|'forwardFor'|'research'|'bindResearch'>;
export class ChatReplies {
  constructor(
    private readonly ports: ReplyPorts,
    private readonly conversations: Pick<Conversations, 'admit' | 'delivered'>,
    private readonly delegations: Delegations,
    private readonly retrieval: Retrieval,
    private readonly drawing: Pick<DrawingHandler, 'submit' | 'queues'>,
    private readonly timers: Pick<ScheduledReplies, 'handle'>,
  ) {}

  async respond(selection: SelectedTurn, signal: AbortSignal): Promise<Outcome> {
    // Keep the gate's selection fixed. Only the reply draft accumulates
    // tool results and mutable grants for follow-up calls.
    const turn={...selection,context:{...selection.context}};
    const { last, context, allowed, suggest, repeated } = turn;
    const { groupId } = last;
    const { models, output } = this.ports;
    signal.throwIfAborted();
    if (!allowed()) return 'skipped';
    const history = this.conversations.admit(last, context.triggers);
    const live=history;
    prepareReply(turn,this.ports,this.delegations,this.drawing.queues);
    if (this.ports.activities && channelFor(groupId).scopeKind==='group' && context.triggers.length===1) {
      const entries=this.ports.activities.list(groupId);
      const selected=entries.filter(item=>last.text.includes('#'+item.id));
      context.activities=(selected.length?selected:entries.filter(item=>!item.detail.closed)).slice(0,6);
    }
    const forwards=context.triggers.filter(m=>this.ports.forwardFor?.(m) && m.attachments.some(a=>a.kind==='forward' && !a.quoted && !a.path));
    const forwardSource=forwards.length===1 ? forwards[0] : undefined;
    context.forwardEnabled=!!forwardSource && context.triggers.every(m=>m.userId===last.userId && m.groupId===groupId);
    const sourceIds = context.triggers.map((m) => m.id);
    const updates=new LookupUpdates(context.triggers);
    const types=this.delegations.agents!.available(groupId);
    const dependencies=new Set<string>();
    if (types.length) {
      context.taskTypes=types;
      context.capture=(content,view)=>captureContext(groupId,content,view,dependencies,context.topicSources);
    }
    const listRecords=()=>this.delegations.ledger?.list(last).filter(t=>
      !t.tool.startsWith('task.') || this.delegations.agents!.allowed(groupId,t.tool.slice(5)))??[];
    const records=listRecords();
    const page=this.delegations.pages.open(last,records);
    if (records.length) {
      context.taskRecords=page.visible;
      if (records.length>taskPageSize || !page.visible.length || page.visible[0]?.index)
        context.taskRecordCount=records.length;
    }
    if (this.ports.documents && (context.triggers.some(m=>m.explicit || m.mentionedBot) || context.interest?.mode==='direct') &&
        context.triggers.every(m=>m.userId===last.userId && this.ports.documents!.accepts(m)) &&
        context.triggers.some(hasUserText)) {
      context.documentEnabled=true;
      context.documentSendEnabled=this.ports.canSendMedia?.('document')!==false;
      context.documentReadEnabled=this.ports.documents.canRead;
      context.documentOptions=this.ports.documents.options(last,context.triggers);
    }
    const send = async (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2, selectedId?:string, beforeDelivery?:()=>void,commit?:()=>void) => {
      abort.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
      const replyToId=selectedId ?? last.id;
      const reference=quoteFor(turn,selectedId,sequence);
      const target=sequence===2 || segments[0]?.type==='voice'
        ? resultTarget(groupId,replyToId,last.timestamp,reference,sequence===2?2:1) :
        {replyToId,...(sequence && {sequence}),...(reference && {reference})};
      const receipt = await output.send(
        {
          groupId,...target,...(sequence===1 && {acknowledgement:true as const}),
          sourceIds: replyToId === last.id ? [...sourceIds,...updates.ids] : [replyToId],
          segments,
        },
        abort,beforeDelivery,commit,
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
      const stickerEnabled=this.ports.canSendMedia?.('image')!==false && !textOnly && !context.toolFeedback && !context.web && !!stickers?.available(groupId);
      const result = await models.ask(
        'main',
        {
          ...context,
          stickerEnabled,
          stickerMoods:stickerEnabled ? stickers?.moods?.(groupId) : undefined,
          // A targeted read returns its own fresh, scoped communication guide.
          ...(context.toolFeedback?.name==='profile_read' && {profile:undefined}),
          ...(['topic_summary','group_recap','forward_read'].includes(context.toolFeedback?.name??'') && {
            profile:undefined,groupProfile:undefined,evidence:undefined,recentTopics:undefined,
          }),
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
          }),
        },
        abort,
      );
      const answer = result.answer ?? readMainAnswer(result.text,{...context,followUp});
      if (result.offeredTools?.includes('reply_sticker')) stickers?.record?.('offered');
      if (answer.tool?.name==='reply_sticker') stickers?.record?.('selected');
      abort.throwIfAborted();
      if (allowed() && context.toolFeedback?.name!=='profile_read' && context.toolFeedback?.name!=='document_read' &&
          !['topic_summary','group_recap','forward_read'].includes(context.toolFeedback?.name??''))
        suggest(answer.profileHints, result.sourceIds);
      return answer;
    };

    const { lookup,delegate,eligible,brief,lookupHost,checksForEvidence } = this.retrieval.plan(
      turn,
      { history, send, ask: askMain, updates },
      signal,
    );
    await brief();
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
    const canSend=allowed();
    if (!canSend || context.triggers.every(repeated)) {
      this.ports.onTurnNote?.(!canSend ? '回复权限已变化' : '本轮消息已由复读处理');
      return 'skipped';
    }
    if (answer.silent) {
      this.ports.onSilent?.();
      this.ports.onTurnNote?.('主模型选择静默');
      return 'skipped';
    }
    if (answer.defer) {
      if (turn.waitForMore?.()) {
        this.ports.onTurnNote?.('主模型等待同一人补充');
        return 'deferred';
      }
      await send([{type:'text',text:'可以再说具体一点吗？'}],signal);
      return 'replied';
    }
    const invocation=answer.tool;
    if (!invocation) {
      await send([{type:'text',text:answer.text}], signal);
      return 'replied';
    }
    this.ports.onTurnNote?.('主模型选择工具 · '+invocation.name);
    const active=()=>allowed() && invocation.active();
    const registered=()=>allowed() && (invocation.registered?.()??invocation.active());
    const host: ChatHost = {
      phase:'initial',prepareTask:type=>this.delegations.agents!.prepare(last,type),
      controlTask:(index,action)=>action==='list'
        ? {kind:'deliver',...page.list(index,{
            ...(this.ports.tools??mainTools).titles(),
            ...Object.fromEntries(types.map(({id,description})=>[taskKey(id),
              description.length<=32 && !/https?:|[@＠]/i.test(description) ? description : id])),
          },()=>active()?listRecords():[])}
        : this.delegations.control(last,page.select(index),action,active),
      ...lookupHost(()=>history.fork(context.triggers)),
      sourceIds,history,live,send,active,eligible,
      delegate:(name,ack,web)=>delegate(invocation.name,name,ack,web,undefined,registered),
      lookup:request=>lookup(invocation.name,request,active),
      stickers:this.ports.stickers,
      documents:this.ports.documents,
      activities:this.ports.activities,
      forward:forwardSource && this.ports.forwardFor?.(forwardSource),
      canSendDocument:()=>context.documentSendEnabled!==false && this.ports.canSendMedia?.('document')!==false,
      voice:this.ports.voice,onVoiceFallback:this.ports.onVoiceFallback,
      submitDrawing:this.drawing.submit.bind(this.drawing),
      schedule:this.ports.schedules && this.timers.handle.bind(this.timers),
      speak:this.delegations.speak.bind(this.delegations),
    };
    const result=await invocation.invoke({groupId,triggers:context.triggers,allowed,signal,host});
    if (result.kind==='handled') return result.outcome;
    if (result.kind==='defer') return this.delegations.submit({
      ...assignment,...result,agentKey:result.agentKey??invocation.name,
      dependencies:result.agentKey?.startsWith('task.') ? dependencies : undefined,
      allowed:()=>active() && (result.valid?.()??true) && checksForEvidence.valid(),updates:result.acceptUpdates ? updates : undefined,
    },signal);
    if (result.kind==='feedback') {
      setFeedback(context,invocation.name,result.data);
      const final=await askMain(history,signal,true);
      if (final.tool || !final.text) throw new BridgeError('INVALID_MAIN_SCHEMA','Expected a final reply.');
      await send([{type:'text',text:final.text}],signal,undefined,undefined,()=>{
        if (!active()) throw new BridgeError('QQ_DENIED','Tool revoked.');
      });
    } else {
      await send(result.segments,signal,undefined,undefined,result.beforeDelivery);
      result.delivered?.();
    }
    return 'replied';
  }
}
