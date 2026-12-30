import { z } from 'zod';
import { isGroup } from '../shared/channel.js';
import { cleanInlineText } from '../shared/inline-text.js';
import { containsCredentials } from '../shared/sensitive-text.js';
import { recognitionScope } from './recognition.js';

export const thresholds=z.strictObject({
  proactiveInterestThreshold:z.int().min(0).max(10),
  continuationInterestThreshold:z.int().min(1).max(10),
  directInterestThreshold:z.int().min(0).max(10),
});
export const interestScope=z.string().regex(/^[a-f0-9]{12}$/);
const time=z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const mentionWindow=z.strictObject({
  weekdays:z.array(z.int().min(1).max(7)).min(1).max(7).refine(days=>new Set(days).size===days.length),
  start:time,end:time,
}).refine(window=>window.start!==window.end);

export const groupRule=thresholds.partial().extend({
  mentionOnly:mentionWindow.optional(),
  attentionNote:z.string().max(200).refine(s=>!containsCredentials(s) && s===cleanInlineText(s)).trim().optional(),
});
export const localInterest=z.strictObject({
  byGroup:z.record(interestScope,groupRule).default({}),
});

export type InterestPolicy=z.infer<typeof thresholds> & {
  interestGroups?:z.infer<typeof localInterest>['byGroup'];
};

// Take one policy snapshot per gate pass. Saving a rule during inference
// must not mix a new threshold with the previous administrator note.
export function interestFor(policy:InterestPolicy,group:string) {
  const rule=isGroup(group) ? policy.interestGroups?.[recognitionScope(group)] : undefined;
  return {
    proactiveInterestThreshold:rule?.proactiveInterestThreshold ?? policy.proactiveInterestThreshold,
    continuationInterestThreshold:rule?.continuationInterestThreshold ?? policy.continuationInterestThreshold,
    directInterestThreshold:rule?.directInterestThreshold ?? policy.directInterestThreshold,
    attentionNote:rule?.attentionNote,
  };
}

// A window belongs to its starting weekday. Only the platform's direct
// mention bit may wake a new group turn inside the half-open interval.
export function mentionsOnly(policy:Pick<InterestPolicy,'interestGroups'>,group:string,now=Date.now()) {
  if (!isGroup(group)) return false;
  const window=policy.interestGroups?.[recognitionScope(group)]?.mentionOnly;
  if (!window) return false;
  const local=new Date(now+8*3600000);
  const time=local.toISOString().slice(11,16);
  const day=local.getUTCDay()||7;
  if (window.start<window.end)
    return time>=window.start && time<window.end && window.weekdays.includes(day);
  return (time>=window.start && window.weekdays.includes(day)) ||
    (time<window.end && window.weekdays.includes(day===1?7:day-1));
}
