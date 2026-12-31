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
  content?:import('./content-settings.js').ContentSettings;
  features?:import('./feature-settings.js').FeatureSettings;
  meter: UsageMeter;
  personality?: PersonalityUpdates;
  configEditable: boolean;
  piNetwork?:import('./pi-network.js').PiNetwork;
  onebot: OneBotConnection;
  qq: QQConnection;
  models: ModelRouter;
  members: MemberDirectory;
  images?: ImageCache;
  research: Research;
  drawTokens: DrawTokens;
  drawings: DrawingQueues;
}

export function projectState(view:StateSources,includeMembers:boolean,cursor?:PollCursor,includePlugins=includeMembers) {
  const {live,profiles}=view.chat;
  view.events.expireMedia();
  const { windowMs, maxBatch, maxWaitMs } = view.config;
  const { phase, detail, identity } = view.connection;
  const { access, events } = view;
  const timers = view.schedules.snapshot();
  const activityRooms=view.chat.activityEnabled ? access.dialogues().filter(room=>room.kind==='group' && room.read) : undefined;
  const activities=activityRooms?.flatMap(room=>view.chat.activities.list(room.groupId,false)
    .map(item=>({...item,group:room.key,scope:room.scope})));
  return {
    version: events.version,
    phase,
    detail,
    identity,
    proxy: qqProxy,
    piNetwork:view.piNetwork?.snapshot(),
    counts: events.counts,
    turnIndex:events.trace?.snapshot(),traceWarning:events.trace?.warning,
    ...(cursor ? {entryDelta:{base:cursor.version,...events.since(cursor.version)}} : {entries:events.entries}),
    contextWarning: view.contexts?.warning || undefined,
    interest: view.interest.snapshot(),
    featureSettings: includePlugins ? view.features?.snapshot() : undefined,
    contentSettings: includePlugins ? view.content?.snapshot() : undefined,
    toolSettings: includePlugins ? view.tools.snapshot() : undefined,
    aggregation: { windowMs, maxBatch, maxWaitMs, directWindowMs: view.config.directWindowMs, maxDirectWaitMs: view.config.maxDirectWaitMs },
    usage: cursor?.usage===view.meter.version ? undefined : view.meter.snapshot(),
    usageRevision:view.meter.version,
    scheduling: view.config.scheduling,
    activities,
    activityWarnings:activityRooms?.flatMap(room=>{
      const warning=view.chat.activities.warning(room.groupId);
      return warning?[{scope:room.scope,warning}]:[];
    }),
    watchTargets:access.watchTargets().map(({key,scope,kind,name,reply})=>({key,scope,kind,name,reply})),
    scheduledTasks: {
      warning: timers.warning,
      rows: timers.rows.map(({ group, ...r }) => ({ ...r, group: gateLabel(group) })),
    },
    personality: view.personality?.snapshot(),
    queues:view.chat.queueStatus(),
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
    profileRefresh: includeMembers && (access.managed || (!access.official && !!identity)) ? { ...profiles.snapshot(), editable: view.configEditable } : undefined,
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
    gateContexts: Array.from(live?.gateHistories ?? [], ([id, h]) => ({
      label: gateLabel(id),
      ...h.stats(),
    })),
    monitoring: access.monitoring && view.models.ready,
    canMonitor: access.canMonitor(),
    observations: access.observations(events.decisions),
    members: includeMembers ? view.members.snapshot(identity ? access.official ? access.knownGroups() : access.activeGroups() : []) : undefined,
    audio:view.chat.audioStats,
    images: view.models.ready || view.images?.imageReady() || view.images?.detailReady()
      ? view.images?.snapshot() : undefined,
    webSearch: access.official || identity ? view.research.stats : undefined,
    drawTokens: view.drawTokens.snapshot(),
    drawings: view.drawings.snapshot(),
  };
}
