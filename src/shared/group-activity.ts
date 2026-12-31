import { z } from 'zod';
import { containsCredentials } from './sensitive-text.js';

export const activityLabel=z.string().trim().min(1).max(80)
  .refine(value=>!containsCredentials(value) && !/[\p{Cc}\p{Cf}<>@]|https?:\/\//iu.test(value));
export const activitySpec=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('poll'),title:activityLabel,
    options:z.array(activityLabel).min(2).max(12).refine(list=>new Set(list).size===list.length)}),
  z.strictObject({kind:z.literal('signup'),title:activityLabel}),
]);
export type ActivitySpec=z.infer<typeof activitySpec>;
export type ActivitySnapshot=ActivitySpec & {counts?:number[];closed?:boolean};
export type ActivityDecoder=(type:string,data:unknown)=>ActivitySnapshot|undefined;

// Only an adapter may interpret its wire schema. Neither the model nor the
// archive gets the original card, participant identities or platform IDs.
export class GroupActivity {
  constructor(readonly snapshot:ActivitySnapshot) {}
  toJSON() {return {kind:this.snapshot.kind};}
}

export function activityText(activity:ActivitySnapshot) {
  const {kind,title,counts}=activity;
  const content=kind==='poll' ? activity.options.map((label,i)=>
    (i+1)+'. '+label+(counts?.[i]===undefined?'':'（'+counts[i]+' 票）')).join(' · ') :
    counts?.[0]===undefined?'':' · '+counts[0]+' 人参加';
  return '〔'+(kind==='poll'?'群投票':'群接龙')+'〕'+title+(kind==='poll'?' · ':'')+content+
    (activity.closed?' · 已结束':'');
}
