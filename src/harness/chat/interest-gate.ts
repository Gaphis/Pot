import { decisionSchema, structured } from '../agents.js';
import type { Conversations } from './conversations.js';
import type { DrawingQueues } from '../drawings.js';
import type { ImagePreparation } from './image-preparation.js';
import { imageSources } from '../image-query.js';
import type { HarnessPorts, Turn, SelectedTurn } from '../ports.js';
import type { Outcome } from '../scheduler.js';

type GatePorts = Pick<
  HarnessPorts,
  | 'models'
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
  | 'web'
  | 'onDecision'
>;
type Respond = (turn: SelectedTurn, signal: AbortSignal) => Promise<Outcome>;
type Resume = (groupId: string, id: string, run: (signal: AbortSignal) => Promise<Outcome>) => void;

export class InterestGate {
  constructor(
    private readonly ports: GatePorts,
    private readonly history: Pick<Conversations, 'gates'>,
    private readonly images: Pick<ImagePreparation, 'imageParent'>,
    private readonly drawings: Pick<DrawingQueues, 'regularAvailable'>,
    private readonly reply: Respond,
  ) {}

  async run(turn: Turn, signal: AbortSignal, resume: Resume): Promise<Outcome> {
    const { context, access, repeated } = turn;
    let last = context.triggers.at(-1)!;
    const { models, profiles } = this.ports;
    // Capture the policy before the call. A positive decision in observation mode is terminal,
    // including direct mentions and requests for retrieval.
    const gateGroup = this.ports.gateOnly?.(last.groupId);
    const gateHistory = this.history.gates.get(last.groupId);
    context.profileEnabled = this.ports.profileEnabled?.(last.groupId);
    context.scheduleEnabled = gateGroup === undefined && !!this.ports.schedules;
    context.detailEnabled = gateGroup === undefined && !!this.ports.inspect;
    context.researchEnabled =
      gateGroup === undefined && this.ports.researchInChat !== false && !!this.ports.research;
    context.webEnabled = gateGroup === undefined && !context.researchEnabled && !!this.ports.web;
    context.drawEnabled =
      gateGroup === undefined &&
      (this.ports.canDraw?.(last.groupId) ?? true) &&
      this.drawings.regularAvailable;
    const sources = context.detailEnabled
      ? imageSources(context.triggers, context.recent ?? [], (m) => this.images.imageParent(m))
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
      last.mentionedBot && !last.explicit && gateGroup === undefined
        ? this.ports.mentions?.start(last, allowed)
        : undefined;
    const gate = await models
      .ask('interest', { ...context, gateHistory, imageOptions, recentTopics }, signal, gateGroup)
      .catch((error) => {
        pendingMention?.cancel?.();
        throw error;
      });
    const decision = gate.decision ?? structured(gate.text, decisionSchema);
    this.ports.onDecision?.({
      reply: decision.reply,
      count: context.triggers.length,
      reason: decision.reason,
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

    if (decision.focus?.length && context.triggers.length > 1) {
      const selected = new Set(decision.focus.map((i) => gate.sourceIds[i]));
      const focused = context.triggers.filter((m) => selected.has(m.id));
      if (focused.length) {
        context.triggers = focused;
        last = focused.at(-1)!;
      }
    }
    const { groupId, userId } = last;
    // Topic references are local to the speaker who owned the gate options.
    const recentRefs =
      userId === topicOwner
        ? recentTopics?.filter((t) => decision.recentRefs?.includes(t.ref)).map((t) => t.ref)
        : undefined;
    // If analysis is slower than the gate, let the room handle its next
    // turn now. Re-enter the foreground only to answer this original @.
    const respond = async (signal: AbortSignal): Promise<Outcome> => {
      context.mention = pendingMention?.value;

      return this.reply(
        { context, access, repeated, last, decision, suggest, recentRefs, allowed, sources },
        signal,
      );
    };
    if (!pendingMention || pendingMention.value) return respond(signal);
    pendingMention.resume = () => {
      if (!signal.aborted && allowed()) resume(groupId, last.id, respond);
    };
    return 'deferred';
  }
}
