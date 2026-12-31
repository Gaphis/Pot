import { fitQuotes, missingQuotes } from './quote-context.js';
import { sourceKey } from '../shared/storage.js';
import { cardSummaries } from './chat/card-summaries.js';
import { fitAmbient } from './chat/ambient.js';
import { channelFor } from '../shared/channel.js';
import { BridgeError } from '../shared/errors.js';
import { today } from './web.js';
import { shortId,type GateHistory } from './gate-history.js';
import { beijing } from './timing.js';
import type { Config, Evidence, Message, Role } from './contracts.js';
import type { TurnData } from './turn-data.js';
import { voiceTurn } from './voice-tool.js';
import { mayStaySilent } from './models/output.js';
import { systemPrompt } from './models/prompts.js';

export { answerSchema, decisionSchema, structured } from './models/output.js';

export interface ContextInput extends TurnData {
  topicSources?:ReadonlyMap<string,readonly string[]>;
  retrievalScope?:string;
  capture?:(content:string,history?:GateHistory)=>void;
  tools?: import('./main-tools.js').MainToolRegistry;
}

type ContextMessage = Pick<
  Message,
  'id' | 'userId' | 'senderName' | 'embedded' | 'clipped' | 'text' | 'replyToId' | 'timestamp' | 'isSelf'
> & { attachments?: Message['attachments'] };

function prefix(text: string, limit: number) {
  const result = text.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(result) ? result.slice(0, -1) : result;
}

// Keep profile JSON valid under a small context budget. Give confirmed
// preferences priority over inferred ones, recent topics and the biography.
function profileExcerpt(raw: string | undefined, budget: number) {
  if (!raw || raw.length <= budget) return raw;
  let profile;
  try { profile = JSON.parse(raw); } catch { return prefix(raw, budget); }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return undefined;
  const reduced:Record<string,unknown>={};
  const fits=(next:Record<string,unknown>)=>JSON.stringify(next).length<=budget;
  if(typeof profile.member==='string' && fits({member:profile.member}))reduced.member=profile.member;
  const preferences=profile.replyPreferences;
  if (preferences && Array.isArray(preferences.explicit) && Array.isArray(preferences.inferred)) {
    const kept={explicit:[] as unknown[],inferred:[] as unknown[]};
    for(const kind of ['explicit','inferred'] as const)for(const value of preferences[kind]){
      const next={...reduced,replyPreferences:{...kept,[kind]:[...kept[kind],value]}};
      if(fits(next))kept[kind].push(value);
    }
    if(kept.explicit.length||kept.inferred.length)reduced.replyPreferences=kept;
  }
  if(typeof profile.summary==='string'){
    let lo=0,hi=profile.summary.length,best='';
    while(lo<=hi){
      const n=Math.floor((lo+hi)/2),value=prefix(profile.summary,n);
      if(fits({...reduced,summary:value})){best=value;lo=n+1;}else hi=n-1;
    }
    if(best)reduced.summary=best;
  }
  for(const key of ['recent','topics']){
    if(!Array.isArray(profile[key]))continue;
    const values:unknown[]=[];
    for(const value of profile[key]){
      if(!fits({...reduced,[key]:[...values,value]}))break;
      values.push(value);
    }
    if(values.length)reduced[key]=values;
  }
  return Object.keys(reduced).length ? JSON.stringify(reduced) : undefined;
}

// Keep data in the user message. Never truncate a serialized JSON object mid-field.
export function buildContext(config: Config, role: Role, input: ContextInput, output = 0) {
  const timeline = role === 'interest' ? input.gateHistory : role === 'main' ? input.mainHistory : undefined;
  const system = systemPrompt(config, role, input, !!timeline);
  const cards=(role==='main' || role==='interest') && !input.scheduled && !input.scheduleFeedback
    ? cardSummaries(input.triggers,Math.min(1200,Math.floor(config.maxContextChars/6))) : undefined;
  if (timeline) {
    const main = role === 'main';
    const day = input.webEnabled || input.researchEnabled ? today() : undefined;
    const shared = { cards, groupProfile: input.groupProfile };
    const extra = main
      ? {
          ...shared,
          today: day,
          interest: input.interest,
          canStaySilent:mayStaySilent(input) || undefined,
          privateTurn:input.followUp ? undefined : input.privateTurn,
          mentionOptions:input.mentionOptions,
          profileTarget:input.profileMention ? 'mentioned' : undefined,
          stickerMoods: input.stickerMoods,
          documents:input.documentOptions,
          voiceReply: voiceTurn(input) ? {tool:'reply_voice', available:true} : undefined,
          imageOptions:input.imageOptions,
          recentTopics:input.recentTopics,
          now:
            input.scheduleEnabled || input.scheduleFeedback || input.scheduled || input.historyEnabled
              ? beijing(Date.now())
              : undefined,
          scheduleFeedback: input.scheduleFeedback,
          toolFeedback: input.toolFeedback,
          followUp: input.followUp && !input.toolFeedback || undefined,
          directResearchOnly: input.researchEnabled && input.directResearchOnly || undefined,
          web: input.web,
          unsupportedEdits:input.unsupportedEdits,
          drawOptions: input.drawOptions,
          pendingTasks: input.pendingTasks,
          taskTypes:input.taskTypes,
          activities:input.activities,
          taskRecords:input.taskRecords,
          taskRecordCount:input.taskRecordCount,
          linkedContext:input.linkedContext,
          recentAmbient:input.recentAmbient,
          lookupSupplements:input.lookupSupplements,
          imageDetail: input.detail,
          profile: profileExcerpt(input.profile, Math.floor(config.maxContextChars / 8)),
          evidence: input.evidence
            ?.slice(0, 3)
            .map((e) => ({
              text: prefix(e.text, 512),
              sourceIds: e.sourceIds.slice(0, 8).map((id) => shortId(id, input.triggers[0]!.groupId)),
            })),
        }
      : undefined;
    if (extra) {
      const max = Math.min(
        config.maxContextChars + (input.web ? 9000 : 0) + (input.linkedContext ? 2048 : 0),
        Math.floor(config.mainContextTokens / 4),
      );
      if (extra.recentAmbient) {
        const other=Buffer.byteLength(JSON.stringify({...extra,recentAmbient:undefined}));
        extra.recentAmbient=fitAmbient(extra.recentAmbient,max-other-20);
      }
      if (Buffer.byteLength(JSON.stringify(extra)) > max) extra.cards=undefined;
      if (extra.web && Buffer.byteLength(JSON.stringify(extra)) > max) {
        const sources = extra.web.sources.slice();
        extra.web = { ...extra.web, sources };
        while (sources.length > 1 && Buffer.byteLength(JSON.stringify(extra)) > max) sources.pop();
        if (Buffer.byteLength(JSON.stringify(extra)) > max) extra.web = { status: 'failed', sources: [] };
      }
      if (Buffer.byteLength(JSON.stringify(extra)) > max) extra.evidence = undefined;
      if (Buffer.byteLength(JSON.stringify(extra)) > max) extra.profile = undefined;
      if (Buffer.byteLength(JSON.stringify(extra)) > max) extra.imageDetail = undefined;
    }
    const tail = main
      ? extra
      : { ...shared, canDefer: input.canDefer };
    return timeline.prepare(
      system,
      input.kind,
      input.triggers,
      main ? config.mainContextTokens : config.gateContextTokens,
      output,
      { ...tail, archivedQuotes:input.archivedQuotes },
      {
        kib: main ? config.historyWindowKiB.main : config.historyWindowKiB.interest,
        keep: config.recentMessages,
        pins: main ? [...(input.contextPins??[]),...(input.imageOptions??[]).map(o=>o.messageId)] : undefined,
      },
    );
  }
  const budget = config.maxContextChars;
  const main = role === 'main';
  const data = {
    kind: input.kind,
    cards,
    canDefer: role === 'interest' ? input.canDefer : undefined,
    archivedQuotes: undefined as ReturnType<typeof fitQuotes>,
    interest: main ? input.interest : undefined,
    stickerMoods: main ? input.stickerMoods : undefined,
    // A private gate keeps short history. Append the new question after it.
    recent: [] as ContextMessage[],
    imageOptions: main ? input.imageOptions : undefined,
    recentTopics: main ? input.recentTopics : undefined,
    today: input.webEnabled ? today() : undefined,
    groupId: input.triggers[0]!.groupId,
    triggers: [] as ContextMessage[],
    evidence: [] as Evidence[],
    imageDetail: main ? input.detail : undefined,
    profile: main ? profileExcerpt(input.profile, Math.floor(budget / 8)) : undefined,
  };
  const limit = Math.floor(budget / Math.max(2, input.triggers.length));
  function project(message: Message, limit: number): ContextMessage {
    const { id, userId, text, replyToId, timestamp, isSelf, attachments } = message;
    const user = channelFor(message.groupId).maskSender ? shortId(userId, message.groupId) : userId;
    return {
      id,
      userId: user,
      senderName: message.senderName,
      timestamp,
      replyToId,
      isSelf,
      text: prefix(text, limit),
      embedded: message.embedded?.slice(),
      clipped: message.clipped,
      attachments: attachments.length
        ? attachments.filter((a, i) => i < 3 || a.description || a.path)
        : undefined,
    };
  }
  const triggers = input.triggers.map((m) => project(m, limit));
  // Large QQ IDs can consume the entire batch budget. Keep short references local to this request.
  const compact =
    input.kind === 'batch' && triggers.length > 1 && JSON.stringify({ ...data, triggers }).length > budget;
  const refs = new Map<string, string>();
  function ref(id: string) {
    if (!refs.has(id)) refs.set(id, 'm' + (refs.size + 1));
    return refs.get(id)!;
  }
  const share = Math.floor((budget - JSON.stringify(data).length) / triggers.length) - 1;
  function add(item: ContextMessage, items: ContextMessage[]) {
    if (compact) {
      item.id = ref(item.id);
      if (item.replyToId) item.replyToId = ref(item.replyToId);
      if (items === data.triggers) {
        const available = share - JSON.stringify({ ...item, text: '' }).length;
        if (available > 0) item.text = prefix(item.text, available);
      }
    }
    items.unshift(item);
    while (JSON.stringify(data).length > budget) {
      if (item.embedded?.length) {
        item.embedded.pop();
        item.clipped = true;
        if (!item.embedded.length) item.embedded = undefined;
      } else if (item.text.length > 2) item.text = prefix(item.text, Math.floor(item.text.length / 2));
      else if (item.attachments?.length) item.attachments.pop();
      else if (data.profile) data.profile = undefined;
      else if (data.imageDetail?.basis && data.imageDetail.basis.length > 48) {
        data.imageDetail = { ...data.imageDetail, basis: prefix(data.imageDetail.basis, 48) };
      } else {
        items.shift();
        return false;
      }
    }
    return true;
  }
  for (const item of triggers.toReversed()) {
    if (!add(item, data.triggers)) break;
  }
  if (!data.triggers.length) throw new BridgeError('CONTEXT_LIMIT', 'Trigger does not fit.');
  const quotes=(role==='interest' || main ? input.archivedQuotes??[] : []).flatMap(quote=>{
    const source=input.triggers.find(m=>shortId(m.id,m.groupId)===quote.triggerId);
    if (!source) return [];
    const triggerId=compact ? refs.get(source.id) : source.id;
    return triggerId && data.triggers.some(row=>row.id===triggerId) ? [{...quote,triggerId}] : [];
  });
  // Reserve the direct quote before filling the private recent window.
  if (quotes.length) data.archivedQuotes=fitQuotes(missingQuotes(quotes,new Map()),budget-JSON.stringify(data).length);
  if (main) {
    for (const fact of input.evidence?.slice(0, 3) ?? []) {
      data.evidence.push({ text: fact.text.slice(0, limit), sourceIds: fact.sourceIds.slice(0, 8) });
      if (JSON.stringify(data).length > budget) data.evidence.pop();
    }
  }
  if (role === 'interest' || main) {
    for (const message of (input.recent ?? []).toReversed()) {
      if (!add(project(message, Math.min(limit, 512)), data.recent)) break;
    }
  }
  if (data.archivedQuotes) {
    const visible=new Map<string,string>();
    const included=new Set([...data.triggers,...data.recent].map(m=>m.id));
    for (const m of [...input.triggers,...(input.recent??[])]) {
      const id=compact ? refs.get(m.id) : m.id;
      if (id && included.has(id)) visible.set(sourceKey(m.groupId,m.id),id);
    }
    data.archivedQuotes=fitQuotes(missingQuotes(quotes,visible),
      budget-JSON.stringify({...data,archivedQuotes:undefined}).length);
  }
  const sourceIds = input.triggers.slice(-data.triggers.length).map((m) => m.id);
  return { system, content: JSON.stringify(data), sourceIds, triggerIds:data.triggers.map(m=>m.id), record: undefined, compaction: undefined, historyLayout: undefined };
}
