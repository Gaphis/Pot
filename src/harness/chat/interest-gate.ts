import { turnCapabilities } from './capabilities.js';
import { channelFor, isGroup } from '../../shared/channel.js';
import { backgroundFor } from './ambient.js';
import { recognitionScope } from '../recognition.js';
import { interestFor } from '../interest-policy.js';
import { snapshotTurn } from './turn-snapshot.js';
import type { GroupMemory } from './group-memory.js';
import { toolModel, permitted } from '../tools.js';
import type { Config } from '../contracts.js';
import type { ContextInput } from '../agents.js';
import { readDecision } from '../models/output.js';
import type { Conversations } from './conversations.js';
import type { DrawingQueues } from '../drawings.js';
import type { ImagePreparation } from './image-preparation.js';
import { imageSources } from '../image-query.js';
import type { HarnessPorts, Turn, SelectedTurn } from '../ports.js';
import type { Outcome } from '../scheduler.js';
import { shortId } from '../gate-history.js';
import { TopicInterest, type InterestPolicy } from '../topic-interest.js';
import { addressed, notifyUnavailable } from './model-failure.js';

export function shortOnly(turn:ContextInput) {
  if (turn.kind!=='batch' || turn.triggers.length!==1) return false;
  const m=turn.triggers[0]!;
  if (m.isSelf || m.mentionedBot || m.explicit || m.replyToId || m.repliesToBot || m.unresolvedQuote ||
      m.mentionTarget || m.clipped || m.attachments.length || m.embedded?.length) return false;
  const text=m.text.trim();
  if (!text || text.length>64) return false;
  if (m.segments?.some(s=>s.type!=='text' || s.origin!=='author')) return false;
  const inline=m.segments?.flatMap(s=>s.type==='text'?s.inline??[]:[]);
  if (inline?.length) return inline.length===1 && inline[0]?.type==='face';
  return /^(?:\p{L}|\p{N})$/u.test(text) ||
    /^(?:\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*|\p{Regional_Indicator}{2})$/u.test(text);
}

type GatePorts = Pick<
  HarnessPorts,
  | 'archive'
  | 'archivedImages'
  | 'models'
  | 'search'
  | 'profiles'
  | 'profileEnabled'
  | 'profileHint'
  | 'gateOnly'
  | 'canReply'
  | 'canDraw'
  | 'detailReady'
  | 'inspect'
  | 'schedules'
  | 'research'
  | 'researchInChat'
  | 'researchAvailable'
  | 'web'
  | 'onTurnNote'
  | 'onDecision'
  | 'notifyModelUnavailable'
>;
type Respond = (turn: SelectedTurn, signal: AbortSignal) => Promise<Outcome>;

function simplePrivateTurn(input:ContextInput) {
  return input.kind==='direct' && channelFor(input.triggers[0]!.groupId).scopeKind==='private' &&
    !input.ragEnabled && !input.webEnabled && !input.recent?.some(m=>m.attachments.length) &&
    input.triggers.every(m=>m.explicit && !m.mentionedBot && !m.noRepeat && !m.clipped &&
      !m.replyToId && !m.unresolvedQuote && !m.embedded?.length && !m.attachments.length &&
      !/https?:\/\//iu.test(m.text)) && input.triggers.reduce((n,m)=>n+m.text.length,0)<=320;
}

export class InterestGate {
  constructor(
    private readonly policy: InterestPolicy & Pick<Config,'tools'|'recentMessages'|'historyWindowKiB'|'ambientMinutes'>,
    private readonly ports: GatePorts,
    private readonly history: Pick<Conversations, 'gates' | 'mainFor' | 'recent' | 'privateQuote'>,
    private readonly images: Pick<ImagePreparation, 'imageParent'>,
    private readonly drawings: Pick<DrawingQueues, 'regularAvailable'>,
    private readonly reply: Respond,
    private readonly groups: GroupMemory,
  ) {}

  async run(turn: Turn, signal: AbortSignal): Promise<Outcome> {
    const { access, repeated } = turn;
    const context = { ...turn.context };
    let last = context.triggers.at(-1)!;
    const { models } = this.ports;
    // Capture the policy before the call. A positive decision in observation mode is terminal,
    // including direct mentions and requests for retrieval.
    const gateGroup = this.ports.gateOnly?.(last.groupId);
    const gateHistory = this.history.gates.get(last.groupId);
    const policy=interestFor(this.policy,last.groupId);
    const capabilities=()=>turnCapabilities(context.triggers,gateGroup===undefined,this.policy.tools,this.ports,this.drawings);
    if (last.explicit && channelFor(last.groupId).scopeKind==='private' && gateGroup===undefined)
      Object.assign(context,capabilities());
    const allowed = () =>
      this.ports.gateOnly?.(last.groupId) === undefined && (this.ports.canReply?.(last.groupId) ?? true);
    const suggest = (hints: number[] | undefined, ids: string[]) => {
      if (!hints || !this.ports.profileEnabled?.(last.groupId) ||
          !permitted(this.policy.tools,last.groupId,'recall_memory',toolModel(models))) return;
      for (const i of new Set(hints)) {
        const original = context.triggers.find((m) => m.id === ids[i]);
        if (original) this.ports.profileHint?.(original);
      }
    };
    if (gateGroup===undefined && simplePrivateTurn(context) && allowed()) {
      context.privateTurn={canDefer:!!context.canDefer,threshold:policy.directInterestThreshold};
      return this.reply({...turn,context,last,allowed,decision:{reply:true,reason:'直接请求'},
        sources:[],trackReply:()=>{},suggest},signal);
    }
    context.groupProfile = this.groups.read(last.groupId);
    const quotes = new Map(context.triggers.filter(m => m.unresolvedQuote || m.replyToId)
      .slice(-4).map(m => [m, this.history.privateQuote(m) ?? this.ports.archive?.quote(m,undefined,true)]));
    const excerpts = () => context.triggers.flatMap(m => {
      const quote = quotes.get(m);
      if (!quote) return [];
      const {images, ...excerpt} = quote;
      return [{triggerId: shortId(m.id, m.groupId), ...excerpt}];
    });
    if (quotes.size) context.archivedQuotes=excerpts();
    turn.inference?.(true);
    const gate = await models
      .ask('interest', { ...context, gateHistory,attentionNote:policy.attentionNote }, signal, gateGroup)
      .catch(async(error) => {
        turn.inference?.(false);
        await notifyUnavailable(this.ports.notifyModelUnavailable,last,error,signal,
          gateGroup===undefined && addressed(context.triggers),true);
        throw error;
      });
    turn.inference?.(false);
    const result = gate.decision ?? readDecision(gate.text,0,gate.sourceIds.map(id=>shortId(id,last.groupId)));
    signal.throwIfAborted();
    if (result.defer && result.reason !== '明确要求安静' && allowed() && turn.waitForMore?.()) {
      this.ports.onTurnNote?.('门控等待同一人补充');
      return 'deferred';
    }
    this.groups.update(last.groupId);
    const selectedIds = result.focus?.length ? new Set(result.focus.map(i => gate.sourceIds[i])) : undefined;
    const focused = context.kind !== 'direct' && selectedIds ? context.triggers.filter(m => selectedIds.has(m.id)) : context.triggers;
    last = focused.at(-1) ?? last;
    if (focused.length) context.triggers = focused;
    const replyTo = focused.findLast(m => m.userId === last.userId && m.replyToId)?.replyToId;
    const linked = replyTo || result.continueFrom || result.reason === '延续对话';
    const quoted = replyTo ? shortId(replyTo, last.groupId) : undefined;
    const recentSelf = linked ? gateHistory?.priorReplies(last, quoted, result.continueFrom) ?? [] : [];
    const interest = (gateHistory?.topics ?? new TopicInterest()).plan(
      policy, context, result, quoted, recentSelf,
    );
    const decision = { ...result, reply: interest.reply };
    context.interest = interest.hint;
    this.ports.onDecision?.({
      reply: decision.reply,
      count: context.triggers.length,
      reason: decision.reason,
      interestScore: interest.score,
      threshold: interest.threshold,
      ...(interest.hint && { interest: interest.hint }),
      gateGroup,
      ...(gateGroup===undefined && isGroup(last.groupId) && allowed() && {
        sample:{scope:recognitionScope(last.groupId),...(shortOnly(context) && {short:true}),raw:result.interestScore,blocked:interest.blocked,kind:context.kind},
      }),
    });
    suggest(decision.profileHints, gate.sourceIds);
    if (gateGroup !== undefined) return 'observed';
    if (!decision.reply) return 'skipped';
    if (context.triggers.every(repeated)) {
      this.ports.onTurnNote?.('本轮消息已由复读处理');
      return 'skipped';
    }

    // Resolve capabilities only after choosing the speaker. Neither earlier
    // group noise nor a later trigger can grant a tool to this turn.
    const {groupId,userId}=last;
    context.recent=this.history.recent(last,context.triggers,this.policy.recentMessages);
    Object.assign(context,capabilities());
    context.contextPins=result.related;
    const extended=result.context?.ambient==='extended';
    const limit=Math.min(8,this.policy.recentMessages)*(extended ? 2 : 1);
    // Widen only the read-only projection, never attachment/tool access.
    const candidates=extended ? this.history.recent(last,context.triggers,limit*2) : context.recent;
    const excluded=new Set(candidates.filter(repeated).map(m=>shortId(m.id,groupId)));
    const mainHistory=this.history.mainFor(groupId);
    Object.assign(context,backgroundFor(gateHistory,mainHistory,context.triggers,
      result.related??[],excluded,{
        limit,extended,ageMs:this.policy.ambientMinutes*60000,
        kib:result.context?.ambient==='none'?0:this.policy.historyWindowKiB.ambient,
      }));
    if (quotes.size) context.archivedQuotes=excerpts();
    const sources=context.detailEnabled ? imageSources(context.triggers,context.recent.filter(m=>!repeated(m)),m=>{
      const parent=this.images.imageParent(m);
      const digests=quotes.get(m)?.images;
      return parent ?? (digests?.length ? this.ports.archivedImages?.(m,digests) : undefined);
    }) : [];
    if (sources.length) context.imageOptions=sources.map(s=>s.option);
    if (context.profileEnabled && context.ragEnabled) {
      const sourcesByRef=new Map<string,readonly string[]>();
      const topics=this.ports.profiles?.topics?.(groupId,userId,sourcesByRef);
      if (topics?.length) {
        context.recentTopics=topics;
        context.topicSources=sourcesByRef;
      }
    }
    const snapshot=snapshotTurn(context,decision,sources);
    return this.reply({...snapshot,access,repeated,last,allowed,suggest,
      inference:turn.inference,trackReply:message=>interest.delivered(shortId(message.id,groupId))},signal);
  }
}
