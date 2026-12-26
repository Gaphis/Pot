import { channelFor } from '../shared/channel.js';
import { BridgeError } from '../shared/errors.js';
import { today } from './web.js';
import { shortId } from './gate-history.js';
import { beijing } from './timing.js';
import type { Config, Evidence, Message, Role } from './contracts.js';
import type { TurnData } from './turn-data.js';
import { voiceTurn } from './voice-tool.js';
import { mayStaySilent } from './models/output.js';
import { systemPrompt } from './models/prompts.js';

export { answerSchema, decisionSchema, structured } from './models/output.js';

export interface ContextInput extends TurnData {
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
  // Per-turn availability belongs after the reusable history. Gate decisions
  // are still checked against the real capability flags before any lookup.
  const gateOptions = role === 'interest' ? [
    input.ragEnabled && 'memory',
    input.researchEnabled && 'research',
    input.scheduleEnabled && 'schedule',
    input.drawEnabled && 'draw',
    input.triggers.some(m=>m.attachments.some(a=>!a.path && !a.quoted &&
      (a.kind==='file' || a.kind.startsWith('application/') || a.kind.startsWith('text/')))) && 'document',
  ].filter(Boolean) : undefined;
  if (timeline) {
    const main = role === 'main';
    const day = input.webEnabled || input.researchEnabled ? today() : undefined;
    const shared = { archivedQuotes: input.archivedQuotes, groupProfile: input.groupProfile };
    const extra = main
      ? {
          ...shared,
          today: day,
          interest: input.interest,
          canStaySilent:mayStaySilent(input) || undefined,
          privateTurn:input.followUp ? undefined : input.privateTurn,
          profileTarget:input.profileMention ? 'mentioned' : undefined,
          stickerMoods: input.stickerMoods,
          documents:input.documentOptions,
          voiceReply: voiceTurn(input) ? {tool:'reply_voice', available:true} : undefined,
          lookupOffer: input.lookupOffer,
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
          mention: input.mention,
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
        config.maxContextChars + (input.web ? 9000 : 0) + (input.mention ? 6000 : 0),
        Math.floor(config.mainContextTokens / 4),
      );
      if (Buffer.byteLength(JSON.stringify(extra)) > max) extra.recentAmbient=undefined;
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
      : { ...shared, gateOptions, canDefer: input.canDefer, imageOptions: input.imageOptions, recentTopics: input.recentTopics, today: day };
    return timeline.prepare(
      system,
      input.kind,
      input.triggers,
      main ? config.mainContextTokens : config.gateContextTokens,
      output,
      tail,
      {
        kib: main ? config.historyWindowKiB.main : config.historyWindowKiB.interest,
        keep: config.recentMessages,
        pins: main
          ? input.mention?.mode === 'analyzed' ? input.mention.sourceIds : undefined
          : input.imageOptions?.map(option => option.messageId),
      },
    );
  }
  const budget = config.maxContextChars;
  const main = role === 'main';
  const data = {
    kind: input.kind,
    gateOptions,
    canDefer: role === 'interest' ? input.canDefer : undefined,
    interest: main ? input.interest : undefined,
    lookupOffer: main ? input.lookupOffer : undefined,
    stickerMoods: main ? input.stickerMoods : undefined,
    // A private gate keeps short history. Append the new question after it.
    recent: [] as ContextMessage[],
    imageOptions: role === 'interest' ? input.imageOptions : undefined,
    recentTopics: role === 'interest' ? input.recentTopics : undefined,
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
  const sourceIds = input.triggers.slice(-data.triggers.length).map((m) => m.id);
  return { system, content: JSON.stringify(data), sourceIds, record: undefined, compaction: undefined, historyLayout: undefined };
}
