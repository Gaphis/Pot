import { basename, dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { Config } from '../harness/contracts.js';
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

export { InputError };
export interface ControllerOptions {
  config: Config;
  file: string;
  models: ModelRouter;
  allowSend: boolean;
  initialUrl: string;
  privateOnly?: boolean;
  images?: ImageCache;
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
  private readonly access: ConversationAccess;
  private readonly chat: ChatSession;
  private readonly qq: QQConnection;
  private readonly onebot: OneBotConnection;
  private readonly handlers: Map<string, Action>;
  private readonly config: Config;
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
      file,
      models,
      allowSend,
      initialUrl,
      privateOnly = false,
      images,
      perPeer = false,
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
    this.members = new MemberDirectory(join(dir, 'qq-members.local.json'), undefined, events.changed);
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
    this.handlers = new Map<string, Action>(
      Object.entries({
        ...connectionActions(link, this.qq, this.onebot),
        ...drawingActions(this.drawings, this.drawTokens, events),
        ...personalityActions(this.personality, this.members, connection, this.access, events),
        ...profile.actions,
        clear: (body: unknown) =>
          events.clear(z.strictObject({ channel: z.enum(['live', 'log']) }).parse(body).channel),
      }),
    );
    events.record('log', 'system', '管理服务已启动，仅监听本机。');
  }

  get version() {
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
    await handler(body);
  }

  async readImage(digest: string) {
    if (
      !this.images ||
      !this.events.entries.live.some((e) => e.images?.some((view) => view.digest === digest))
    )
      return;
    return this.images.read(digest).catch(() => undefined);
  }

  snapshot() {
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
      aggregation: { windowMs, maxBatch, maxWaitMs },
      usage: this.meter.snapshot(),
      scheduling: this.config.scheduling,
      scheduledTasks: {
        warning: timers.warning,
        rows: timers.rows.map(({ group, ...r }) => ({ ...r, group: gateLabel(group) })),
      },
      personality: this.personality?.snapshot(),
      background: live?.delegations.snapshot(gateLabel) ?? [],
      managed: access.managed,
      revocationOnly: access.revocationOnly,
      dialogues: access
        .dialogues(true)
        .map(({ groupId, ...d }) => ({ ...d, profiles: access.canRead(groupId) ? this.profiles.list(groupId) : [] })),
      profileRefresh: access.managed ? this.profiles.snapshot() : undefined,
      config: this.onebot.prefs,
      official: access.official,
      qq: access.qq,
      peers: access.peers,
      qr: this.qq.qr,
      saved: this.qq.login,
      modelReady: this.models.ready,
      sending: access.sending && access.canSend(),
      allowSend: access.canSend(),
      privateOnly: access.privateOnly,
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
      members: this.members.snapshot(access.official && identity ? access.knownGroups() : []),
      images: this.images?.snapshot(),
      webSearch: access.official ? this.research.stats : undefined,
      drawTokens: this.drawTokens.snapshot(),
      drawings: this.drawings.snapshot(),
    };
  }

  async shutdown() {
    // Do not run the user-facing disconnect action, which disables auto-login.
    await this.disconnect();
    await this.drawings.idle();
    await this.schedules.close();
    await this.meter.flush();
  }

  async disconnect(reason = '', resume?: () => void) {
    this.resume = resume;
    this.connection.stop(reason);
    if (resume) this.connection.phase = 'retrying';
    this.qq.close();
    this.onebot.close();
    this.access.disconnect(!!resume);
    const stopped = this.chat.stop(!!resume);
    this.events.record('log', reason ? 'error' : 'system', reason || '已停止连接。');
    try {
      await stopped;
      await Promise.all([this.contexts?.flush(), this.members.flush(), this.meter.flush()]);
    } catch {
      this.events.record('log', 'error', '断开连接时未能完整保存会话状态。');
    }
    // A manual disconnect or a later connection failure supersedes this retry.
    if (resume && this.resume === resume && this.connection.phase === 'retrying') {
      this.resume = undefined;
      resume();
    }
  }
}
