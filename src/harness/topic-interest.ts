import { channelFor } from '../shared/channel.js';
import { z } from 'zod';
import type { Config, Message, Trigger } from './contracts.js';

export type InterestPolicy = Pick<Config,
  'proactiveInterestThreshold' | 'continuationInterestThreshold' | 'directInterestThreshold'
>;

export interface InterestHint {
  mode: 'direct' | 'continuation' | 'mention';
  mentionBonus?: number;
  score?: number;
  threshold: number;
  lowInterest: boolean;
  nextScore?: number;
  windDown: boolean;
}

const lifetime = 30 * 60_000;
const maxTopics = 24;
const maxReplies = 32;
export const savedTopics = z.array(z.strictObject({
  replies: z.array(z.string().min(1).max(64)).min(1).max(maxReplies),
  turns: z.int().positive(),
  updated: z.int().nonnegative(),
  closed: z.boolean(),
})).max(maxTopics);
type Topic = z.infer<typeof savedTopics>[number];
export const reasons = ['直接请求', '被点名', '延续对话', '感兴趣', '群聊问句', '明确要求安静', '普通闲聊'] as const;
export const interestDecision = z.strictObject({
  reply: z.boolean(),
  interestScore: z.int().min(0).max(10).optional().catch(undefined),
  continueFrom: z.string().min(1).max(64).optional().catch(undefined),
  topicProgress: z.enum(['new', 'repeat']).optional().catch(undefined),
  reason: z.enum(reasons).optional().catch(undefined),
});
type Decision = z.infer<typeof interestDecision>;
type Turn = {kind: Trigger; triggers: readonly Message[]};
export const mentionBonus = 1;

// A group @ affects queue priority, but does not imply a request. Look at
// the entire merged turn because its last supplement might have no @.
export function requiresAnswer(turn: Turn, reason?: Decision['reason']) {
  return reason === '直接请求' ||
    turn.triggers.some(m => m.explicit || channelFor(m.groupId).scopeKind==='private') ||
    (turn.kind === 'direct' && !turn.triggers.some(m => m.mentionedBot));
}

export function considersReply(turn: Turn, decision: Decision) {
  return decision.reason !== '明确要求安静' &&
    (decision.reply || (requiresAnswer(turn, decision.reason) && decision.interestScore !== undefined));
}

// Each three follow-ups cost two points, with a small recovery on the third.
// Forecast with the same raw score so retries never reroll the stopping point.
function scoreAt(raw: number, turns: number) {
  if (!turns) return raw;
  const offset = turns - 1;
  const loss = 2 * Math.floor(offset / 3) + [0, 1.5, 1][offset % 3]!;
  return Math.max(0, raw - loss);
}

// One per group. Only confirmed self message IDs are topic anchors. A receipt
// and its asynchronous final answer can both be quoted but cost one turn.
export class TopicInterest {
  constructor(private topics: Topic[] = []) {}

  snapshot() {
    return this.topics.length ? structuredClone(this.topics) : undefined;
  }

  plan(
    config: InterestPolicy,
    turn: Turn,
    decision: Decision,
    quoted: string | undefined,
    recentSelf: { id: string; timestamp: number }[],
  ) {
    const { reason, interestScore: raw, continueFrom } = decision;
    const direct = requiresAnswer(turn, reason);
    const mentioned = !direct && (reason === '被点名' || turn.triggers.some(m => m.mentionedBot));
    const cutoff = Date.now() - lifetime;
    this.topics = this.topics.filter(t => t.updated > cutoff);
    const anchor = recentSelf.find(m => m.id === quoted) ??
      (continueFrom ? recentSelf.find(m => m.id === continueFrom)
        : reason === '延续对话' ? recentSelf.at(-1) : undefined);
    // Pre-upgrade timelines have speaker and time data but no topic metadata.
    // Encoded timestamps in the model timeline use seconds.
    const topic = anchor && (this.topics.find(t => t.replies.includes(anchor.id)) ??
      (anchor.timestamp * 1000 > cutoff
        ? { replies: [anchor.id], updated: anchor.timestamp * 1000, turns: 1, closed: false }
        : undefined));
    const turns = topic?.turns ?? 0;
    // New evidence can revive attention for this turn, but never reset the
    // decay or reopen a closed thread. Do not assume more evidence next turn.
    const adjustment = !topic ? 0 : decision.topicProgress === 'new' ? 1 :
      decision.topicProgress === 'repeat' ? -1 : 0;
    const bonus = mentioned && raw !== undefined ? Math.min(mentionBonus,10 - raw) : 0;
    const score = raw === undefined ? undefined : scoreAt(Math.min(10,raw + bonus + adjustment), turns);
    const threshold = direct ? config.directInterestThreshold
      : topic ? config.continuationInterestThreshold : config.proactiveInterestThreshold;
    const lowInterest = score !== undefined && score < threshold;
    const nextScore = topic && raw !== undefined ? scoreAt(raw, turns + 1) : undefined;
    const windDown = !!topic && (topic.closed ||
      (nextScore !== undefined && nextScore < config.continuationInterestThreshold));
    const hint: InterestHint | undefined = direct || topic || mentioned
      ? { mode: direct ? 'direct' : topic ? 'continuation' : 'mention', score, threshold, lowInterest,
          nextScore, windDown, ...(mentioned && raw !== undefined && {mentionBonus:bonus}) }
      : undefined;
    // Retain the gate's explicit yes/no for older unscored mentions. A
    // scored mention always passes the same threshold as the surrounding chat.
    const meetsThreshold = score === undefined ? mentioned : !lowInterest;
    const reply = considersReply(turn, decision) && (direct || (!topic?.closed && meetsThreshold));

    let counted = false;
    const current: Topic = topic ?? { replies: [], turns: 0, updated: 0, closed: false };
    const delivered = (id: string) => {
      if (!counted) {
        current.turns++;
        current.closed ||= windDown;
        counted = true;
      }
      current.updated = Date.now();
      current.replies = [...current.replies, id].slice(-maxReplies);
      this.topics = [...this.topics.filter(t => t !== current), current].slice(-maxTopics);
    };
    return { reply, score, threshold, hint, delivered };
  }
}
