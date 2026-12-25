import { z } from 'zod';
import type { Fact } from './profile-fact.js';
import { BridgeError } from '../shared/errors.js';

export const preferenceBasis = {
  replyExplicit: '本人明确要求',
  replyInferred: '多次反馈推断',
  replyPending: '待确认反馈，未采用',
  replyManual: '本机纠正',
} as const;

export function isReplyPreference(fact: Fact) {
  return isReplyKind(fact.kind);
}

export function preferenceLabel(kind: string) {
  return isReplyKind(kind) ? preferenceBasis[kind] : undefined;
}

function isReplyKind(kind: string): kind is keyof typeof preferenceBasis {
  return Object.hasOwn(preferenceBasis, kind);
}

export const replyTopic = z.enum(['篇幅','语气','结构','举例','解释深度','互动','语言','称呼']);
export const replyBasis = z.enum(['explicit','inferred']);

// Candidates are private to the next profile update. Only matching evidence
// from this member's verified history may raise one to an inferred preference.
export function mergePreference(
  prior: Fact | undefined,
  next: Fact,
  basis: z.infer<typeof replyBasis>,
  supportingRef?: string,
) {
  if (supportingRef && (basis !== 'inferred' || prior?.ref !== supportingRef ||
      !['replyInferred','replyPending'].includes(prior.kind))) {
    throw new BridgeError('PROFILE_INVALID','Invalid earlier feedback reference.');
  }
  if (basis === 'explicit') return {...next, kind:'replyExplicit'};
  if (prior && (prior.kind === 'replyExplicit' || prior.kind === 'replyManual')) return prior;
  const evidence = [...(supportingRef && prior ? prior.evidence : []), ...next.evidence];
  const unique = new Map(evidence.map(e => [e.source,e]));
  const verified = [...unique.values()].slice(-3);
  if (verified.length < 2) {
    if (prior?.kind === 'replyInferred') return prior;
    return {...next,kind:'replyPending',evidence:verified};
  }
  return {...next,kind:'replyInferred',evidence:verified};
}

export function replyGuidance(facts: Fact[]) {
  const explicit: string[] = [], inferred: string[] = [];
  for (const f of facts) {
    const value = f.topic + ' · ' + f.text;
    if (f.kind === 'replyInferred') inferred.push(value);
    if (f.kind === 'replyExplicit' || f.kind === 'replyManual') explicit.push(value);
  }
  if (explicit.length || inferred.length) return {explicit,inferred};
}
