import { BridgeError } from '../bridge/protocol.js';
import type { Detail, ImageOption } from './image-query.js';
import type { MentionContext } from './mention.js';
import { today, type WebEvidence } from './web.js';
import { shortId, type GateHistory } from './gate-history.js';
import { beijing, type ScheduleFeedback } from './timing.js';
import type { DrawAccess } from './commands.js';
import type { Config, Evidence, Message, Role, Trigger, TopicOption } from './contracts.js';
import { voiceTurn } from './voice-tool.js';
import { systemPrompt } from './models/prompts.js';
import type { InterestHint } from './chat/topic-interest.js';

export { answerSchema, decisionSchema, structured } from './models/output.js';

export interface ContextInput {
  kind: Trigger;
  canDefer?: boolean;
  groupProfile?: string;
  historyEnabled?: boolean;
  fuzzyEnabled?: boolean;
  archivedQuotes?: (Omit<import('./group-archive.js').ArchivedQuote, 'images'> & {triggerId: string})[];
  tools?: import('./main-tools.js').MainToolRegistry;
  toolHints?: string[];
  toolFeedback?: {name:string; data:unknown};
  interest?: InterestHint;
  lookupOffer?: string;
  gateHistory?: GateHistory;
  mainHistory?: GateHistory;
  triggers: Message[];
  recent?: Message[];
  evidence?: Evidence[];
  profile?: string;
  detail?: Detail;
  profileEnabled?: boolean;
  ragEnabled?: boolean;
  recentTopics?: TopicOption[];
  detailEnabled?: boolean;
  imageOptions?: ImageOption[];
  webEnabled?: boolean;
  shareEnabled?: boolean;
  researchEnabled?: boolean;
  directResearchOnly?: boolean;
  scheduleEnabled?: boolean;
  scheduleFeedback?: ScheduleFeedback;
  scheduled?: boolean;
  pendingTasks?: string[];
  mention?: MentionContext;
  followUp?: boolean;
  web?: WebEvidence;
  voiceEnabled?: boolean;
  drawEnabled?: boolean;
  unsupportedEdits?: number[];
  drawOptions?: { source: number; reference: DrawAccess['referenceKind'] | 'none' }[];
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
  if (!profile?.replyPreferences) return prefix(raw, budget);
  const { member, replyPreferences } = profile;
  if (!Array.isArray(replyPreferences.explicit) || !Array.isArray(replyPreferences.inferred)) return undefined;
  const explicit = [...replyPreferences.explicit], inferred = [...replyPreferences.inferred];
  while (explicit.length || inferred.length) {
    const reduced = JSON.stringify({ member, replyPreferences: { explicit, inferred } });
    if (reduced.length <= budget) return reduced;
    (inferred.length ? inferred : explicit).pop();
  }
  return undefined;
}

// Keep data in the user message. Never truncate a serialized JSON object mid-field.
export function buildContext(config: Config, role: Role, input: ContextInput, output = 0) {
  const timeline = role === 'interest' ? input.gateHistory : role === 'main' ? input.mainHistory : undefined;
  const system = systemPrompt(config, role, input, !!timeline);
  if (timeline) {
    const main = role === 'main';
    const day = input.webEnabled || input.researchEnabled ? today() : undefined;
    const shared = { archivedQuotes: input.archivedQuotes, groupProfile: input.groupProfile };
    const extra = main
      ? {
          ...shared,
          today: day,
          interest: input.interest,
          voiceReply: voiceTurn(input) ? {tool:'reply_voice', available:true} : undefined,
          lookupOffer: input.lookupOffer,
          now:
            input.scheduleEnabled || input.scheduleFeedback || input.scheduled || input.historyEnabled
              ? beijing(Date.now())
              : undefined,
          scheduleFeedback: input.scheduleFeedback,
          toolFeedback: input.toolFeedback,
          web: input.web,
          unsupportedEdits:input.unsupportedEdits,
          drawOptions: input.drawOptions,
          pendingTasks: input.pendingTasks,
          mention: input.mention,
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
      : { ...shared, canDefer: input.canDefer, imageOptions: input.imageOptions, recentTopics: input.recentTopics, today: day };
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
    canDefer: role === 'interest' ? input.canDefer : undefined,
    interest: main ? input.interest : undefined,
    lookupOffer: main ? input.lookupOffer : undefined,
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
    const user = message.groupId.startsWith('qq:') ? shortId(userId, message.groupId) : userId;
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
