import type { AdminEvents } from './events.js';
import type { Config } from '../harness/contracts.js';
import type { Connection } from './transport/lifecycle.js';
import type { ConversationAccess } from './transport/access.js';
import type { ChatSession } from './session/session.js';
import type { ScheduledTasks } from '../harness/scheduled-tasks.js';
import type { ModelContexts } from './model-contexts.js';
import type { InterestSettings } from './interest-settings.js';
import type { ToolSettings } from './tool-settings.js';
import type { UsageMeter } from '../harness/usage.js';
import type { PersonalityUpdates } from './personality.js';
import type { OneBotConnection } from './transport/onebot.js';
import type { QQConnection } from './transport/qq.js';
import type { ModelRouter } from '../harness/models.js';
import type { MemberDirectory } from './members.js';
import type { ImageCache } from './images.js';
import type { Research } from './session/research.js';
import type { DrawTokens } from './draw-tokens.js';
import type { DrawingQueues } from '../harness/drawings.js';
import { gateLabel } from './events.js';
import { mentionContextTokens } from '../harness/mention.js';
import { qqProxy } from '../network/qq.js';
import type { PollCursor } from './runtime/ipc.js';

interface StateSources {
  events: AdminEvents;
  config: Config;
  connection: Connection;
  access: ConversationAccess;
  chat: ChatSession;
  schedules: ScheduledTasks;
  contexts?: ModelContexts;
  interest: InterestSettings;
  tools: ToolSettings;
  meter: UsageMeter;
  personality?: PersonalityUpdates;
  configEditable: boolean;
  onebot: OneBotConnection;
  qq: QQConnection;
  models: ModelRouter;
  members: MemberDirectory;
  images?: ImageCache;
  research: Research;
  drawTokens: DrawTokens;
  drawings: DrawingQueues;
}

export function projectState(view:StateSources,includeMembers:boolean,cursor?:PollCursor) {
  const {live,profiles}=view.chat;
  view.events.expireMedia();
  const { windowMs, maxBatch, maxWaitMs } = view.config;
  const { phase, detail, identity } = view.connection;
  const { access, events } = view;
  const timers = view.schedules.snapshot();
  return {
    version: events.version,
    phase,
    detail,
    identity,
    proxy: qqProxy,
    counts: events.counts,
    ...(cursor ? {entryDelta:{base:cursor.version,...events.since(cursor.version)}} : {entries:events.entries}),
    contextWarning: view.contexts?.warning || undefined,
    interest: view.interest.snapshot(),
    toolSettings: includeMembers ? view.tools.snapshot() : undefined,
    aggregation: { windowMs, maxBatch, maxWaitMs, directWindowMs: view.config.directWindowMs, maxDirectWaitMs: view.config.maxDirectWaitMs },
    usage: cursor?.usage===view.meter.version ? undefined : view.meter.snapshot(),
    usageRevision:view.meter.version,
    scheduling: view.config.scheduling,
    scheduledTasks: {
      warning: timers.warning,
      rows: timers.rows.map(({ group, ...r }) => ({ ...r, group: gateLabel(group) })),
    },
    personality: view.personality?.snapshot(),
    background: live?.delegations.snapshot(gateLabel) ?? [],
    managed: access.managed,
    archiveGroups: view.chat.archiveKeys(),
    stickerRevision:view.chat.stickers.revision,
    stickerStats:{...view.chat.stickers.stats},
    archiveRetentionDays: view.config.groupArchive.retentionDays,
    archiveEditable: view.configEditable,
    voiceEnabled: view.chat.voiceEnabled,
    revocationOnly: access.revocationOnly,
    dialogues: access
      .dialogues(true)
      .map(({ groupId, ...d }) => ({ ...d, profiles: includeMembers && access.canRead(groupId) ? profiles.list(groupId) : [] })),
    profileRefresh: includeMembers && access.managed ? { ...profiles.snapshot(), editable: view.configEditable } : undefined,
    config: view.onebot.prefs,
    official: access.official,
    qq: access.qq,
    peers: access.peers,
    qr: view.qq.qr,
    saved: view.qq.login,
    modelReady: view.models.ready,
    modelPauses: view.models.pauses,
    modelRecovering: view.models.recovering,
    sending: access.sending && access.canSend(),
    suspendedSending: access.suspendedSending,
    allowSend: access.canSend(),
    privateOnly: access.privateOnly,
    historyWindowKiB: view.config.historyWindowKiB,
    gateContextTokens: view.config.gateContextTokens,
    mainContextTokens: view.config.mainContextTokens,
    mainContexts: Array.from(live?.mainHistories ?? [], ([id, h]) => ({
      label: gateLabel(id),
      ...h.stats(),
    })),
    mentionContextTokens,
    mentionContexts: Array.from(live?.mentions?.histories ?? [], ([id, h]) => ({
      label: gateLabel(id),
      ...h.stats(),
    })),
    gateContexts: Array.from(live?.gateHistories ?? [], ([id, h]) => ({
      label: gateLabel(id),
      ...h.stats(),
    })),
    monitoring: access.monitoring && view.models.ready,
    canMonitor: access.canMonitor(),
    observations: access.observations(events.decisions),
    members: includeMembers ? view.members.snapshot(access.official && identity ? access.knownGroups() : []) : undefined,
    images: view.images?.snapshot(),
    webSearch: access.official ? view.research.stats : undefined,
    drawTokens: view.drawTokens.snapshot(),
    drawings: view.drawings.snapshot(),
  };
}
