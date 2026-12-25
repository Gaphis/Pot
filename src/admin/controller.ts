import { basename, dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { Config, VoiceProvider } from '../harness/contracts.js';
import { DrawingQueues, type DrawingProviders } from '../harness/drawings.js';
import { mentionContextTokens } from '../harness/mention.js';
import type { ModelRouter } from '../harness/models.js';
import { ScheduledTasks } from '../harness/scheduled-tasks.js';
import { UsageMeter } from '../harness/usage.js';
import type { WebAgent, WebLookup } from '../harness/web.js';
import { qqProxy } from '../network/qq.js';
import { ChatSession } from './session/session.js';
import { Connection, InputError, type TransportContext } from './transport/lifecycle.js';
import { connectionActions } from './transport/actions.js';
import { ConversationAccess } from './transport/access.js';
import { DrawTokens } from './draw-tokens.js';
import { AdminEvents, gateLabel } from './events.js';
import { drawingActions, personalityActions, profileActions } from './feature-actions.js';
import type { ImageCache } from './images.js';
import { MemberDirectory } from './members.js';
import type { ModelContexts } from './model-contexts.js';
import { OneBotConnection } from './transport/onebot.js';
import { PersonalityUpdates, type PersonalityRuntime } from './personality.js';
import { QQConnection } from './transport/qq.js';
import { QQLoginStore } from './qq-login.js';
import { Research } from './session/research.js';
import { hash } from './profile-store.js';
import { saveProfileLimit } from './profile-settings.js';
import { archiveActions, archiveConfirmation } from './archive-settings.js';
import { ToolSettings } from './tool-settings.js';
import { InterestSettings } from './interest-settings.js';

export { InputError };
export interface ControllerOptions {
  config: Config;
  configFile?: string;
  file: string;
  models: ModelRouter;
  allowSend: boolean;
  initialUrl: string;
  privateOnly?: boolean;
  images?: ImageCache;
  voice?: VoiceProvider;
  tools?: import('../harness/main-tools.js').MainToolRegistry;
  perPeer?: boolean;
  web?: WebLookup;
  draw?: DrawingProviders;
  contexts?: ModelContexts;
  webAgent?: WebAgent;
  personalityRuntime?: PersonalityRuntime;
}

// Existing embedders can keep passing positional arguments.
type LegacyOptions = [
  Config,
  string,
  ModelRouter,
  boolean,
  string,
  boolean?,
  ImageCache?,
  boolean?,
  WebLookup?,
  DrawingProviders?,
  ModelContexts?,
  WebAgent?,
  PersonalityRuntime?,
];
function options(args: [ControllerOptions] | LegacyOptions): ControllerOptions {
  if (args.length === 1) return args[0];
  const [
    config,
    file,
    models,
    allowSend,
    initialUrl,
    privateOnly,
    images,
    perPeer,
    web,
    draw,
    contexts,
    webAgent,
    personalityRuntime,
  ] = args;
  return {
    config,
    file,
    models,
    allowSend,
    initialUrl,
    privateOnly,
    images,
    perPeer,
    web,
    draw,
    contexts,
    webAgent,
    personalityRuntime,
  };
}

type Action = (body: unknown) => void | Promise<void>;

export class Controller {
  private readonly events = new AdminEvents();
  private readonly connection = new Connection(this.events);
  private resume?: () => void;
  private mutations = Promise.resolve();
  private readonly cleanups = new Set<Promise<void>>();
  private closing = false;
  private readonly access: ConversationAccess;
  private readonly chat: ChatSession;
  private readonly qq: QQConnection;
  private readonly onebot: OneBotConnection;
  private readonly handlers: Map<string, Action>;
  private readonly config: Config;
  private readonly interest: InterestSettings;
  private readonly tools: ToolSettings;
  private readonly configEditable: boolean;
  private readonly models: ModelRouter;
  private readonly images?: ImageCache;
  private readonly contexts?: ModelContexts;
  private readonly members: MemberDirectory;
  private readonly personality?: PersonalityUpdates;
  private readonly schedules: ScheduledTasks;
  private readonly drawings: DrawingQueues;
  private readonly drawTokens: DrawTokens;
  private readonly research: Research;
  readonly meter: UsageMeter;
  readonly profileDetail: ReturnType<typeof profileActions>['profileDetail'];

  constructor(...args: [ControllerOptions] | LegacyOptions) {
    const {
      config,
      configFile,
      file,
      models,
      allowSend,
      initialUrl,
      privateOnly = false,
      images,
      perPeer = false,
      voice,
      tools,
      web,
      draw,
      contexts,
      webAgent,
      personalityRuntime,
    } = options(args);
    const dir = dirname(file);
    const memoryRoot = join(basename(dir) === 'config' ? dirname(dir) : dir, 'memory');
    const { events, connection } = this;
    this.config = config;
    this.interest = new InterestSettings(config, configFile);
    this.configEditable = !!configFile;
    this.models = models;
    this.images = images;
    this.contexts = contexts;
    this.access = new ConversationAccess(join(dir, 'qq-bot.local.json'), {
      allowSend,
      privateOnly,
      perPeer,
      ready: () => models.ready,
      changed: events.changed,
    });
    this.meter = new UsageMeter(join(dir, 'token-usage.local.json'), events.changed);
    models.onUsage((event) => {
      this.meter.record(event);
      events.usage(event);
    });
    this.drawings = new DrawingQueues(config.drawing, draw, events.changed, events.drawingIssue);
    this.drawTokens = new DrawTokens(memoryRoot);
    this.members = new MemberDirectory(join(dir, 'qq-members.local.json'), undefined, events.changed,config.repeat);
    if (personalityRuntime)
      this.personality = new PersonalityUpdates(
        join(dir, 'personality-access.local.json'),
        models,
        personalityRuntime,
      );
    this.schedules = new ScheduledTasks(join(memoryRoot, 'scheduled-tasks.sqlite'), (event) => {
      if (event)
        events.record(
          'log',
          event.status === 'sent' ? 'system' : 'error',
          [
            '定时任务 #' + event.id,
            gateLabel(event.groupId),
            event.status === 'sent' ? '发送成功' : event.status,
          ].join(' · '),
        );
      else events.changed();
    });
    this.research = new Research(events, models, webAgent, web);
    this.chat = new ChatSession({
      config,
      memoryRoot,
      voice,
      tools,
      models,
      events,
      connection,
      images,
      contexts,
      access: this.access,
      members: this.members,
      personality: this.personality,
      drawings: this.drawings,
      drawTokens: this.drawTokens,
      schedules: this.schedules,
      research: this.research,
    });
    const link: TransportContext = {
      state: connection,
      access: this.access,
      chat: this.chat,
      events,
      disconnect: (reason, resume) => this.disconnect(reason, resume),
    };
    this.qq = new QQConnection(link, new QQLoginStore(dir));
    this.onebot = new OneBotConnection(link, file, initialUrl);
    const profile = profileActions(this.profiles, this.access, models, events);
    this.profileDetail = profile.profileDetail;
    this.tools=new ToolSettings(config.tools,configFile,()=>this.access.dialogues(true),()=>({
      reply_voice:[...(voice?.providerIds ?? [])],
      draw:this.drawings.providerIds(),
      web_research:webAgent?.providerIds() ?? [],
    }),tools);
    const archive=archiveActions(config,configFile,this.chat.archive,key=>this.archiveGroup(key));
    this.chat.archive.maintain();
    this.handlers = new Map<string, Action>(
      Object.entries({
        ...connectionActions(link, this.qq, this.onebot),
        ...drawingActions(this.drawings, this.drawTokens, events),
        ...personalityActions(this.personality, this.members, connection, this.access, events),
        ...profile.actions,
        'profile-limit': (body: unknown) => {
          saveProfileLimit(config, configFile, body);
          events.record('log', 'system', '已更新群内 @ 刷新上限，今日已用次数保留。');
        },
        'archive-clear-retained': async (body:unknown)=>{
          const {group,through}=archiveConfirmation.parse(body);
          const allowed=()=>!this.closing && this.retainedBounds.get(group)===through &&
            !this.chat.archiveKeys().some(row=>row.key===group);
          if (!allowed()) throw new InputError('存档或读取权限已变化，请重新列出存档。');
          await this.chat.archive.clearRetained(group,through,allowed);
          this.retainedBounds.delete(group);
          events.record('log','system','已清空所选未开放群存档。');
        },
        'archive-clear': async (body:unknown)=>{
          await archive['archive-clear'](body);
          events.record('log','system','已清空所选群的本机消息存档。');
        },
        'archive-retention': (body:unknown)=>{
          archive['archive-retention'](body);
          events.record('log','system','已更新群消息保留天数。');
        },
        'tool-settings': (body:unknown)=>{
          this.tools.save(body);
          events.record('log','system','工具策略和供应方已更新。');
        },
        'interest-settings': (body: unknown) => {
          this.interest.save(body);
          events.record('log', 'system', '已更新兴趣门控阈值，下一次门控判断生效。');
        },
        clear: (body: unknown) =>
          events.clear(z.strictObject({ channel: z.enum(['live', 'log']) }).parse(body).channel),
      }),
    );
    events.record('log', 'system', '管理服务已启动，仅监听本机。');
  }

  get version() {
    this.events.expireMedia();
    return this.events.version;
  }
  set version(value: number) {
    this.events.version = value;
  }
  private get live() {
    return this.chat.live;
  }
  private get profiles() {
    return this.chat.profiles;
  }

  restore(startup = true) {
    this.qq.restore(startup);
  }
  accepts(auth: string | undefined) {
    return this.onebot.accepts(auth);
  }
  attach(socket: WebSocket) {
    this.onebot.attach(socket);
  }

  bridgeStatus(connected: boolean, web?: WebLookup) {
    this.research.web = web;
    this.chat.sync();
    this.events.record(
      'log',
      connected && this.models.ready ? 'system' : 'error',
      !connected
        ? 'Pi 子进程已退出，暂停模型调用并自动重启。'
        : this.models.ready
          ? 'Pi 子进程已恢复，已重新核对模型和会话权限。'
          : 'Pi 已重新连接，请检查模型配置与登录状态。',
    );
  }

  async action(name: string, body: unknown) {
    const handler = this.handlers.get(name);
    if (!handler) throw new InputError('未知操作。');
    if (this.closing) throw new InputError('服务正在关闭。');
    // POSTs from separate tabs share the same order. Never poison the
    // next action if an earlier validation or write failed.
    const result = this.mutations.then(async () => {
      while (this.connection.phase === 'disconnecting' && this.cleanups.size) await Promise.all(this.cleanups);
      if (this.closing) throw new InputError('服务正在关闭。');
      await handler(body);
    });
    this.mutations = result.catch(() => {});
    await result;
  }

  private readonly retainedBounds = new Map<string,number>();

  async retainedArchives(input:unknown) {
    z.strictObject({}).parse(input);
    const stored=await this.chat.archive.retained();
    const active=new Set(this.chat.archiveKeys().map(row=>row.key));
    const entries=stored.filter(row=>!active.has(row.group));
    this.retainedBounds.clear();
    for (const row of entries) this.retainedBounds.set(row.group,row.through);
    return {entries};
  }

  private archiveGroup(key:string) {
    const id=this.chat.archiveGroups().find(g=>hash(g)===key);
    if (!id) throw new InputError('该群当前未授权读取。');
    return id;
  }

  groupMessages(input: unknown) {
    const {group, ...query} = z.strictObject({
      group: z.string().regex(/^[a-f0-9]{64}$/),
      before: z.int().positive().optional(),
      limit: z.int().min(1).max(100).optional(),
      query: z.string().trim().max(128).optional(),
    }).parse(input);
    return this.chat.archive.page(this.archiveGroup(group), query);
  }

  async readImage(digest: string) {
    this.events.expireMedia();
    if (
      !this.images ||
      !this.events.entries.live.some((e) => e.images?.some((view) => view.digest === digest))
    )
      return;
    return this.images.read(digest).catch(() => undefined);
  }

  snapshot(includeMembers = true) {
    this.events.expireMedia();
    const { windowMs, maxBatch, maxWaitMs } = this.config;
    const { phase, detail, identity } = this.connection;
    const { access, events, live } = this;
    const timers = this.schedules.snapshot();
    return {
      version: events.version,
      phase,
      detail,
      identity,
      proxy: qqProxy,
      counts: events.counts,
      entries: events.entries,
      contextWarning: this.contexts?.warning || undefined,
      interest: this.interest.snapshot(),
      toolSettings: includeMembers ? this.tools.snapshot() : undefined,
      aggregation: { windowMs, maxBatch, maxWaitMs, directWindowMs: this.config.directWindowMs, maxDirectWaitMs: this.config.maxDirectWaitMs },
      usage: this.meter.snapshot(),
      scheduling: this.config.scheduling,
      scheduledTasks: {
        warning: timers.warning,
        rows: timers.rows.map(({ group, ...r }) => ({ ...r, group: gateLabel(group) })),
      },
      personality: this.personality?.snapshot(),
      background: live?.delegations.snapshot(gateLabel) ?? [],
      managed: access.managed,
      archiveGroups: this.chat.archiveKeys(),
      archiveRetentionDays: this.config.groupArchive.retentionDays,
      archiveEditable: this.configEditable,
      voiceEnabled: this.chat.voiceEnabled,
      revocationOnly: access.revocationOnly,
      dialogues: access
        .dialogues(true)
        .map(({ groupId, ...d }) => ({ ...d, profiles: includeMembers && access.canRead(groupId) ? this.profiles.list(groupId) : [] })),
      profileRefresh: includeMembers && access.managed ? { ...this.profiles.snapshot(), editable: this.configEditable } : undefined,
      config: this.onebot.prefs,
      official: access.official,
      qq: access.qq,
      peers: access.peers,
      qr: this.qq.qr,
      saved: this.qq.login,
      modelReady: this.models.ready,
      sending: access.sending && access.canSend(),
      suspendedSending: access.suspendedSending,
      allowSend: access.canSend(),
      privateOnly: access.privateOnly,
      historyWindowKiB: this.config.historyWindowKiB,
      gateContextTokens: this.config.gateContextTokens,
      mainContextTokens: this.config.mainContextTokens,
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
      monitoring: access.monitoring && this.models.ready,
      canMonitor: access.canMonitor(),
      observations: access.observations(events.decisions),
      members: includeMembers ? this.members.snapshot(access.official && identity ? access.knownGroups() : []) : undefined,
      images: this.images?.snapshot(),
      webSearch: access.official ? this.research.stats : undefined,
      drawTokens: this.drawTokens.snapshot(),
      drawings: this.drawings.snapshot(),
    };
  }

  async drain() {
    this.closing = true;
    await Promise.all([this.chat.drain(), this.mutations]);
  }

  async shutdown() {
    // Do not run the user-facing disconnect action, which disables auto-login.
    this.closing = true;
    await this.mutations;
    this.chat.archive.stopMaintenance();
    await Promise.all([this.disconnect(), ...this.cleanups]);
    await this.drawings.idle();
    await this.schedules.close();
    await this.meter.flush();
  }

  async disconnect(reason = '', resume?: () => void) {
    this.resume = resume;
    this.connection.stop(reason, resume ? 'retrying' : 'disconnecting');
    this.qq.close();
    this.onebot.close();
    this.access.disconnect(!!resume);
    const stopped = this.chat.stop(!!resume);
    this.events.record('log', reason ? 'error' : 'system', reason || '已停止连接。');
    const cleanup = stopped.then(async () => {
      await Promise.all([this.contexts?.flush(), this.members.flush(), this.meter.flush()]);
    }).catch(() => {
      this.events.record('log', 'error', '断开连接时未能完整保存会话状态。');
    });
    this.cleanups.add(cleanup);
    await cleanup;
    this.cleanups.delete(cleanup);
    // A manual disconnect may overtake a transport failure. Neither path
    // may admit a new session until both have finished releasing the old one.
    if (this.cleanups.size) {
      // Only the last cleanup finalizes the phase. Other callers must still
      // wait for that phase transition before returning their snapshot.
      while (this.cleanups.size) await Promise.all(this.cleanups);
      return;
    }
    const next = this.resume;
    this.resume = undefined;
    if (next && this.connection.phase === 'retrying' && !this.closing) next();
    else {
      this.connection.stop(this.connection.detail);
      this.events.changed();
    }
  }
}
