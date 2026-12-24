import { z } from 'zod';
import type { Config, Trigger } from '../contracts.js';
import type { decisionSchema } from '../models/output.js';

export type InterestPolicy = Pick<Config,
  'proactiveInterestThreshold' | 'continuationInterestThreshold' | 'directInterestThreshold'
>;

export interface InterestHint {
  mode: 'direct' | 'continuation';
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
type Decision = z.infer<typeof decisionSchema>;

function directed(kind: Trigger, reason: Decision['reason']) {
  return kind === 'direct' || reason === '被点名' || reason === '直接请求';
}

// The direct threshold only changes the hint. With a valid assessment Main
// decides even if the gate itself did not want to participate.
export function considersReply(kind: Trigger, decision: Decision) {
  return decision.reason !== '明确要求安静' &&
    (decision.reply || (directed(kind, decision.reason) && decision.interestScore !== undefined));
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
    kind: Trigger,
    decision: Decision,
    quoted: string | undefined,
    recentSelf: { id: string; timestamp: number }[],
  ) {
    const { reason, interestScore: raw, continueFrom } = decision;
    const direct = directed(kind, reason);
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
    const score = raw === undefined ? undefined : scoreAt(Math.min(10,raw + adjustment), turns);
    const threshold = direct ? config.directInterestThreshold
      : topic ? config.continuationInterestThreshold : config.proactiveInterestThreshold;
    const lowInterest = score !== undefined && score < threshold;
    const nextScore = topic && raw !== undefined ? scoreAt(raw, turns + 1) : undefined;
    const windDown = !!topic && (topic.closed ||
      (nextScore !== undefined && nextScore < config.continuationInterestThreshold));
    const hint: InterestHint | undefined = direct || topic
      ? { mode: direct ? 'direct' : 'continuation', score, threshold, lowInterest, nextScore, windDown }
      : undefined;
    const reply = considersReply(kind, decision) &&
      (direct || (!topic?.closed && score !== undefined && score >= threshold));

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
