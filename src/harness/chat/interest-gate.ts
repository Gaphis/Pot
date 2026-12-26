import { gateCapabilities } from './capabilities.js';
import { snapshotTurn } from './turn-snapshot.js';
import type { GroupMemory } from './group-memory.js';
import { researchMode } from './page-targets.js';
import type { ToolPolicy } from '../tools.js';
import { decisionSchema, structured } from '../agents.js';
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

export class InterestGate {
  constructor(
    private readonly policy: InterestPolicy & {tools: ToolPolicy},
    private readonly ports: GatePorts,
    private readonly history: Pick<Conversations, 'gates' | 'admit' | 'messages'>,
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
    Object.assign(context,gateCapabilities(context.triggers,gateGroup===undefined,this.policy.tools,this.ports,this.drawings));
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
    const allowed = () =>
      this.ports.gateOnly?.(last.groupId) === undefined && (this.ports.canReply?.(last.groupId) ?? true);
    const pendingMention =
      context.triggers.some(m => m.mentionedBot) && !last.explicit && gateGroup === undefined
        ? this.ports.mentions?.start(last, allowed, context.triggers)
        : undefined;
    const gate = await models
      .ask('interest', { ...context, gateHistory, imageOptions, recentTopics }, signal, gateGroup)
      .catch(async(error) => {
        pendingMention?.cancel?.();
        await notifyUnavailable(this.ports.notifyModelUnavailable,last,error,signal,
          gateGroup===undefined && addressed(context.triggers));
        throw error;
      });
    const parsed = gate.decision ?? structured(gate.text, decisionSchema);
    const result = context.ragEnabled ? parsed : {...parsed, needRag:false};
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
      this.policy, context, result, quoted, recentSelf,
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
    const suggest = (hints: number[] | undefined, ids: string[]) => {
      if (!context.profileEnabled || !hints) return;
      for (const i of new Set(hints)) {
        const original = context.triggers.find((m) => m.id === ids[i]);
        if (original) this.ports.profileHint?.(original);
      }
    };
    suggest(decision.profileHints, gate.sourceIds);
    if (gateGroup !== undefined) return 'observed';
    if (!decision.reply || context.triggers.every((m) => repeated(m))) {
      pendingMention?.cancel?.();
      return 'skipped';
    }

    if (focused.length) context.triggers = focused;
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
      userId === topicOwner
        ? recentTopics?.filter((t) => decision.recentRefs?.includes(t.ref)).map((t) => t.ref)
        : undefined;
    // If analysis is slower than the gate, let the room handle its next
    // turn now. Re-enter the foreground only to answer this original @.
    const snapshot = snapshotTurn(context, decision, recentRefs, sources);
    const selected: SelectedTurn = {
      ...snapshot, access, repeated, last, suggest, allowed,
      trackReply: message => interest.delivered(shortId(message.id, groupId)),
    };
    const respond = (signal: AbortSignal) => this.reply({
      ...selected, context: {...snapshot.context,mention:pendingMention?.value},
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
