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
export const groupRule=thresholds.partial().extend({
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
