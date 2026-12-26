import { gateCapabilities } from './capabilities.js';
import { channelFor, isGroup } from '../../shared/channel.js';
import { recentAmbient } from './ambient.js';
import { interestFor } from '../interest-policy.js';
import { snapshotTurn } from './turn-snapshot.js';
import type { GroupMemory } from './group-memory.js';
import { researchMode } from './page-targets.js';
import type { ToolPolicy } from '../tools.js';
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

type GatePorts = Pick<
  HarnessPorts,
  | 'archive'
  | 'archivedImages'
  | 'models'
  | 'search'
  | 'profiles'
  | 'profileEnabled'
  | 'profileHint'
  | 'mentions'
  | 'gateOnly'
  | 'canReply'
  | 'canDraw'
  | 'inspect'
  | 'schedules'
  | 'research'
  | 'researchInChat'
  | 'researchAvailable'
  | 'web'
  | 'onDecision'
  | 'notifyModelUnavailable'
>;
type Respond = (turn: SelectedTurn, signal: AbortSignal) => Promise<Outcome>;
type Resume = (groupId: string, id: string, run: (signal: AbortSignal) => Promise<Outcome>) => void;

function simplePrivateTurn(input:ContextInput) {
  return input.kind==='direct' && channelFor(input.triggers[0]!.groupId).scopeKind==='private' &&
    !input.ragEnabled && !input.webEnabled && !input.recent?.some(m=>m.attachments.length) &&
    input.triggers.every(m=>m.explicit && !m.mentionedBot && !m.noRepeat && !m.clipped &&
      !m.replyToId && !m.unresolvedQuote && !m.embedded?.length && !m.attachments.length &&
      !/https?:\/\//iu.test(m.text)) && input.triggers.reduce((n,m)=>n+m.text.length,0)<=320;
}

export class InterestGate {
  constructor(
    private readonly policy: InterestPolicy & {tools: ToolPolicy;recentMessages:number},
    private readonly ports: GatePorts,
    private readonly history: Pick<Conversations, 'gates' | 'main' | 'admit' | 'messages'>,
    private readonly images: Pick<ImagePreparation, 'imageParent'>,
    private readonly drawings: Pick<DrawingQueues, 'regularAvailable'>,
    private readonly reply: Respond,
    private readonly groups: GroupMemory,
  ) {}

  async run(turn: Turn, signal: AbortSignal, resume: Resume): Promise<Outcome> {
    const { access, repeated } = turn;
    const context = { ...turn.context };
    let last = context.triggers.at(-1)!;
    const { models, profiles } = this.ports;
    // Capture the policy before the call. A positive decision in observation mode is terminal,
    // including direct mentions and requests for retrieval.
    const gateGroup = this.ports.gateOnly?.(last.groupId);
    const gateHistory = this.history.gates.get(last.groupId);
    const policy=interestFor(this.policy,last.groupId);
    Object.assign(context,gateCapabilities(context.triggers,gateGroup===undefined,this.policy.tools,this.ports,this.drawings));
    const allowed = () =>
      this.ports.gateOnly?.(last.groupId) === undefined && (this.ports.canReply?.(last.groupId) ?? true);
    const suggest = (hints: number[] | undefined, ids: string[]) => {
      if (!context.profileEnabled || !hints) return;
      for (const i of new Set(hints)) {
        const original = context.triggers.find((m) => m.id === ids[i]);
        if (original) this.ports.profileHint?.(original);
      }
    };
    if (gateGroup===undefined && simplePrivateTurn(context) && allowed()) {
      context.privateTurn={canDefer:!!context.canDefer,threshold:policy.directInterestThreshold};
      return this.reply({...turn,context,last,allowed,decision:{reply:true,reason:'直接请求',needRag:false},
        sources:[],trackReply:()=>{},suggest},signal);
    }
    context.groupProfile = this.groups.read(last.groupId);
    const quotes = new Map(context.triggers.filter(m => m.unresolvedQuote || m.replyToId)
      .slice(-4).map(m => [m, this.ports.archive?.quote(m)]));
    const excerpts = (imageOnly?: typeof last, missingOnly = false) => context.triggers.flatMap(m => {
      const quote = quotes.get(m);
      if (!quote || m === imageOnly || (missingOnly && m.replyToId && this.history.messages.get(m.groupId,m.replyToId))) return [];
      const {images, ...excerpt} = quote;
      return [{triggerId: shortId(m.id, m.groupId), ...excerpt}];
    });
    if (quotes.size) context.archivedQuotes = excerpts(undefined,true);
    const sources = context.detailEnabled
      ? imageSources(context.triggers, context.recent ?? [], (m) => {
          const parent = this.images.imageParent(m);
          const digests = quotes.get(m)?.images;
          return parent ?? (digests?.length ? this.ports.archivedImages?.(m, digests) : undefined);
        })
      : [];
    const imageOptions = sources.length ? sources.map((s) => s.option) : undefined;
    const topicOwner = last.userId;
    const topics =
      gateGroup === undefined && context.profileEnabled
        ? profiles?.topics?.(last.groupId, topicOwner)
        : undefined;
    const recentTopics = topics?.length ? topics : undefined;
    const canAnalyze=gateGroup===undefined && !last.explicit && isGroup(last.groupId) && !!this.ports.mentions;
    // Only a known, distant, explicit quote merits speculative work. In
    // particular an ordinary @ can be rejected or deferred without a call.
    const distant=canAnalyze && context.triggers.some(m=>m.mentionedBot && m.replyToId &&
      !context.recent?.slice(-8).some(r=>r.id===m.replyToId) && this.history.messages.get(m.groupId,m.replyToId));
    let pendingMention=distant ? this.ports.mentions?.start(last,allowed,context.triggers) : undefined;
    turn.inference?.(true);
    const gate = await models
      .ask('interest', { ...context, gateHistory, imageOptions, recentTopics,attentionNote:policy.attentionNote }, signal, gateGroup)
      .catch(async(error) => {
        turn.inference?.(false);
        pendingMention?.cancel?.();
        await notifyUnavailable(this.ports.notifyModelUnavailable,last,error,signal,
          gateGroup===undefined && addressed(context.triggers),true);
        throw error;
      });
    turn.inference?.(false);
    const parsed = gate.decision ?? readDecision(gate.text);
    const result = {...parsed,needRag:!!context.ragEnabled && (parsed.context?.memory ?? parsed.needRag),
      imageQuery:parsed.context?.vision===false ? undefined : parsed.imageQuery ??
        (parsed.context?.vision && sources.length===1
          ? {source:1,images:'all' as const,position:'all' as const,intent:'detail' as const} : undefined)};
    signal.throwIfAborted();
    if (result.defer && result.reason !== '明确要求安静' && allowed() && turn.waitForMore?.()) {
      pendingMention?.cancel?.();
      return 'deferred';
    }
    this.groups.update(last.groupId);
    const selectedIds = result.focus?.length ? new Set(result.focus.map(i => gate.sourceIds[i])) : undefined;
    const focused = context.kind !== 'direct' && selectedIds ? context.triggers.filter(m => selectedIds.has(m.id)) : context.triggers;
    last = focused.at(-1) ?? last;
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
    });
    suggest(decision.profileHints, gate.sourceIds);
    if (gateGroup !== undefined) return 'observed';
    if (!decision.reply || context.triggers.every((m) => repeated(m))) {
      pendingMention?.cancel?.();
      return 'skipped';
    }

    if (focused.length) context.triggers = focused;
    const analyze=result.context?.mention ?? result.needMentionContext ?? distant;
    if (canAnalyze && analyze && allowed()) {
      pendingMention ??= this.ports.mentions?.start(last,allowed,context.triggers);
    } else {
      pendingMention?.cancel?.();
      pendingMention=undefined;
    }
    // A targeted inspection supplies its own finding. Do not reintroduce
    // the text surrounding a skipped image via the ambient window.
    if (!result.imageQuery) {
      context.recentAmbient=recentAmbient(this.history,context.triggers,result.context?.ambient ?? 'recent',
        this.policy.recentMessages,repeated);
    }
    if (quotes.size) {
      // An inspection request brings back its finding, not unrelated text
      // adjacent to a picture that never entered Main's conversation.
      const query = decision.imageQuery;
      const target = query && typeof query === 'object' ? sources[query.source - 1] : undefined;
      context.archivedQuotes = excerpts(target?.option.from === 'quote' ? target.trigger : undefined);
    }
    if (context.researchEnabled) Object.assign(context,researchMode(context.triggers,this.ports.researchAvailable));
    const { groupId, userId } = last;
    // Topic references are local to the speaker who owned the gate options.
    const recentRefs =
      userId === topicOwner && result.context?.memory!==false
        ? recentTopics?.filter((t) => decision.recentRefs?.includes(t.ref)).map((t) => t.ref)
        : undefined;
    // If analysis is slower than the gate, let the room handle its next
    // turn now. Re-enter the foreground only to answer this original @.
    const snapshot = snapshotTurn(context, decision, recentRefs, sources);
    const selected: SelectedTurn = {
      ...snapshot, access, repeated, last, suggest, allowed, inference:turn.inference,
      trackReply: message => interest.delivered(shortId(message.id, groupId)),
    };
    const respond = (signal: AbortSignal) => this.reply({
      ...selected, context: {...snapshot.context,mention:pendingMention?.value,
        recentAmbient:pendingMention?.value?.mode==='fallback' || pendingMention?.value?.summary
          ? undefined : snapshot.context.recentAmbient},
    }, signal);
    if (!pendingMention || pendingMention.value) return respond(signal);
    signal.throwIfAborted();
    if (!allowed()) {
      pendingMention.cancel?.();
      return 'skipped';
    }
    const live = this.history.admit(last, context.triggers);
    selected.deferred = { live, view: live.fork(context.triggers) };
    pendingMention.resume = () => {
      if (!signal.aborted && allowed()) resume(groupId, last.id, respond);
    };
    return 'deferred';
  }
}
