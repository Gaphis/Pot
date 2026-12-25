import type { Fact } from './profile-fact.js';
import { z } from 'zod';
import { BridgeError } from '../shared/errors.js';
import { isReplyPreference, mergePreference, preferenceLabel, replyBasis, replyGuidance, replyTopic } from './reply-preferences.js';

const short = (n:number) => z.string().regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/).trim().min(1).max(n);
export const factText = short(80);
export const preferenceText = short(48);
const support = z.strictObject({source:z.string().regex(/^s[1-9]\d*$/),excerpt:short(120)});
const ref=z.string().regex(/^C\d{2,}$/);
const topicFields={topic:short(24),text:factText,evidence:z.array(support).min(1).max(3)};
const proposal = z.strictObject({
  schemaVersion:z.literal(1),
  facts:z.array(z.union([
    z.strictObject({keep:ref}),
    z.strictObject({
      kind:z.enum(['address','interest','preference','communication','activity']),
      ...topicFields,
    }),
  ])).max(12),
  summary:z.array(z.int().min(0).max(11)).max(3),
  replyPreferences:z.array(z.strictObject({
    ...topicFields,topic:replyTopic,text:preferenceText,basis:replyBasis,supportingRef:ref.optional(),
  })).max(replyTopic.options.length).default([]),
  recent:z.array(z.strictObject(topicFields)).max(4).default([]),
  retired:z.array(z.strictObject({
    ref,reason:z.enum(['withdrawn','corrected']),evidence:support,
  })).max(12),
});

export interface ProfileEvent {
  seq:number; source:string; at:number; body:string; image:number; forwarded:number; mentioned:number;
}
export type { Fact } from './profile-fact.js';
export interface Profile {
  facts:Fact[]; summary:string[]; serial:number;
}
export interface Stats {
  messages:number;original:number;forwardOnly:number;images:number;mentionsBot:number;
}
export const emptyProfile=():Profile=>({facts:[],summary:[],serial:0});
export const emptyStats=():Stats=>({messages:0,original:0,forwardOnly:0,images:0,mentionsBot:0});

const observedAt=(f:Fact)=>Math.max(...f.evidence.map(e=>e.at));
const shortDate=(ms:number)=>new Date(ms+8*3600000).toISOString().slice(0,10);

// v1 persisted activities beside stable facts. Keep the original evidence and
// revision IDs, but never let a past event act as a trait or consume a trait slot.
export function separateProfile(p:Profile,cutoff=0) {
  const stable=p.facts.filter(f=>f.kind!=='activity' && !isReplyPreference(f));
  const preferences=p.facts.filter(f=>isReplyPreference(f) &&
    (f.kind!=='replyInferred' || f.evidence.length>=2) &&
    (f.kind!=='replyPending' || observedAt(f)>=cutoff));
  const recent=p.facts.filter(f=>f.kind==='activity' && observedAt(f)>=cutoff)
    .sort((a,b)=>observedAt(b)-observedAt(a)).slice(0,6);
  const summary=p.summary.filter(ref=>stable.some(f=>f.ref===ref));
  return {stable,recent,summary,preferences};
}

export function currentProfile(p:Profile,cutoff:number):Profile {
  const {stable,recent,summary,preferences}=separateProfile(p,cutoff);
  // Older snapshots may still contain excerpts. Do not carry them into
  // the next draft, published version or readable profile.
  const facts=[...stable,...recent,...preferences].map(f=>({
    ...f,evidence:f.evidence.map(({source,at})=>({source,at})),
  }));
  return {serial:p.serial,facts,summary};
}

export function profileInput(profile:Profile,revision:number, stats:Stats, events:ProfileEvent[]) {
  const {stable,recent,summary,preferences}=separateProfile(profile);
  return JSON.stringify({
    previous:{revision,facts:stable.map(({ref,kind,topic,text})=>({ref,kind,topic,text})),summary,
      recentTopics:recent.map(f=>f.topic),
      replyPreferences:preferences.map(({ref,kind,topic,text})=>({ref,kind,topic,text}))},
    stats,utterances:events.map((e,i)=>({source:'s'+(i+1),text:e.body,...(e.mentioned && {mentionedBot:true})})),
  });
}

export function parseProposal(raw:string) {
  try {return proposal.parse(JSON.parse(raw));}
  catch {throw new BridgeError('PROFILE_INVALID','Invalid profile output.');}
}

export function applyProfile(previous:Profile,events:ProfileEvent[],raw:string):Profile {
  const reject=():never=>{throw new BridgeError('PROFILE_INVALID','Unverified profile update.');};
  const value=parseProposal(raw);
  const prior=separateProfile(previous);
  const preferences=new Map(prior.preferences.map(f=>[f.topic,f]));
  const old=new Map(prior.stable.map(item=>[item.ref,item]));
  function consume(id:string) {
    const item=old.get(id);
    if(!item)return reject();
    old.delete(id);
    return item;
  }
  function confirm(s:z.infer<typeof support>, conclusion?:string) {
    const e=events[Number(s.source.slice(1))-1];
    if(!e || !e.body.includes(s.excerpt))return reject();
    if(conclusion) {
      // Reject full-sentence copies, including quotes with a short preface.
      // Short names and phrases can legitimately coincide with the source.
      const words=(text:string)=>text.replace(/[\s\p{P}]/gu,'');
      const quote=words(s.excerpt);
      const claim=words(conclusion);
      const original=words(e.body);
      if((original.length>=10 && claim.includes(original)) ||
          (quote.length>=10 && claim.includes(quote) && /[「“『"]/.test(conclusion)))return reject();
    }
    // The quotation is used only to validate the model's claim. A scoped
    // identifier and time are enough for withdrawal, deduplication and expiry.
    return {source:e.source,at:e.at};
  }
  let serial=previous.serial;
  function add(f:z.infer<typeof proposal>['recent'][number],kind:string):Fact {
    if(new Set(f.evidence.map(e=>e.source)).size!==f.evidence.length)return reject();
    const evidence=f.evidence.map(e=>confirm(e,kind==='address' ? undefined : f.text));
    return {topic:f.topic,text:f.text,kind,ref:'C'+String(++serial).padStart(2,'0'),evidence};
  }
  const facts=value.facts.map(f=>'keep' in f ? consume(f.keep) : add(f,f.kind));
  for(const removal of value.retired){
    const preference=prior.preferences.find(f=>f.ref===removal.ref);
    if(preference) {
      if(!preferences.delete(preference.topic))return reject();
    } else consume(removal.ref);
    confirm(removal.evidence);
  }
  const seen=new Set<string>();
  for(const entry of value.replyPreferences){
    if(seen.has(entry.topic))return reject();
    seen.add(entry.topic);
    const proposed=add(entry,'replyPending');
    const previous=preferences.get(entry.topic);
    preferences.set(entry.topic,mergePreference(previous,proposed,entry.basis,entry.supportingRef));
  }
  if(old.size || new Set(value.summary).size!==value.summary.length ||
      new Set(facts.map(f=>f.topic+'\0'+f.text)).size!==facts.length)return reject();
  const summary=value.summary.map(i=>facts[i]?.ref ?? reject());
  const recent=new Map(prior.recent.map(f=>[f.topic,f]));
  for(const f of [...facts.filter(f=>f.kind==='activity'),...value.recent.map(f=>add(f,'activity'))]){
    recent.set(f.topic,f);
  }
  return currentProfile({serial,facts:[...facts.filter(f=>f.kind!=='activity'),...recent.values(),...preferences.values()],summary},0);
}

export function selectFacts(profile:Profile) {
  return profile.summary.flatMap(id=>profile.facts.filter(f=>f.kind!=='activity' && f.ref===id));
}

// Only published long-term traits are searchable. Never return source text,
// pending inferences, data from another member, or database identifiers.
export function lookupProfile(profile:Profile, topic:string):string[] {
  const normalize=(value:string)=>value.normalize('NFKC').trim().toLowerCase();
  const term=normalize(topic);
  if (!term) return [];
  const {stable}=separateProfile(profile);
  return stable.map(fact=>{
    const key=normalize(fact.topic);
    const rank=key===term ? 3 : key.includes(term) ? 2 : normalize(fact.text).includes(term) ? 1 : 0;
    return {rank,text:fact.text};
  }).filter(hit=>hit.rank).sort((a,b)=>b.rank-a.rank).slice(0,2).map(hit=>hit.text);
}

export function readProfile(profile:Profile, level:0|1|2, query:string, member:string|undefined, recentRefs:string[]=[]) {
  if(!level || !profile.facts.length)return;
  const short=selectFacts(profile);
  const {stable,recent,preferences}=separateProfile(profile);
  const replyPreferences=replyGuidance(preferences);
  const extra=level===2 ? stable.filter(f=>!short.includes(f) && query.includes(f.topic)).slice(0,2) : [];
  const relevant=recent.filter(f=>recentRefs.includes(f.ref)).slice(0,2);
  if(!short.length&&!extra.length&&!relevant.length&&!replyPreferences)return;
  return JSON.stringify({member,replyPreferences,summary:short.length ? short.map(f=>f.text).join('。').slice(0,240) : undefined,
    recent:relevant.length ? relevant.map(f=>({date:shortDate(observedAt(f)),text:f.text})) : undefined,
    topics:extra.length ? extra.map(f=>({topic:f.topic,text:f.text})) : undefined});
}

const md=(s:string)=>s.replace(/[\r\n\p{Cc}]/gu,' ').replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replace(/[\\`*_[\]|#]/g,'\\$&');
const beijingTime = (ms:number) => new Date(ms+8*3600000).toISOString().slice(0,19).replace('T',' ');

export function renderProfile(p:Profile,info:{name:string;member:string;scope:string;revision:number;
    at:number;from:number;to:number;stats:Stats}) {
  const {stable,recent,preferences}=separateProfile(p);
  const lines=['# '+md(info.name)+' 的群内画像','',
    '会话 '+info.scope+' · 成员 '+info.member+' · 第 '+info.revision+' 版',
    '','上次刷新（北京时间）'+beijingTime(info.at),
    '','本次新增 '+info.stats.messages+' 条，正文 '+info.stats.original+' 条，纯转发 '+info.stats.forwardOnly+
      ' 条，图片消息 '+info.stats.images+' 条，直接提及 '+info.stats.mentionsBot+' 条。'];
  const item=(f:Fact)=>md(f.topic)+' · '+md(f.text);
  lines.push('','## 长期特征','');
  const traits=stable.filter(f=>f.kind!=='communication');
  if(!traits.length)lines.push('暂无足够的本人自述。');
  for(const f of traits)lines.push('- '+item(f));
  const style=stable.filter(f=>f.kind==='communication');
  if(style.length)lines.push('','## 本人表达习惯','',...style.map(f=>'- '+item(f)));
  lines.push('','## 回复偏好','');
  const active=preferences.filter(f=>f.kind!=='replyPending');
  if(!active.length)lines.push('暂无明确要求或足够的反馈。');
  for(const f of active)lines.push('- '+preferenceLabel(f.kind)+' · '+item(f));
  lines.push('','## 近期话题','');
  if(!recent.length)lines.push('暂无可用的近期话题。');
  for(const f of recent)lines.push('- '+shortDate(observedAt(f))+' · '+item(f));
  return [...lines,''].join('\n');
}
