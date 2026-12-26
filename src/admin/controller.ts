import type { TransportContext } from './transport/context.js';
import { basename, dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import type { Config } from '../harness/contracts.js';
import { DrawingQueues } from '../harness/drawings.js';
import { mainTools } from '../harness/main-tools.js';
import type { PollCursor } from './runtime/ipc.js';
import type { ModelRouter } from '../harness/models.js';
import { ScheduledTasks } from '../harness/scheduled-tasks.js';
import { UsageMeter } from '../harness/usage.js';
import type { WebLookup } from '../harness/web.js';
import { projectState } from './state.js';
import { ChatSession } from './session/session.js';
import { Connection, InputError } from './transport/lifecycle.js';
import { connectionActions } from './transport/actions.js';
import { ConversationAccess } from './transport/access.js';
import { DrawTokens } from './draw-tokens.js';
import { AdminEvents, gateLabel } from './events.js';
import { drawingActions, personalityActions, profileActions, settingsActions } from './feature-actions.js';
import type { ImageCache } from './images.js';
import { MemberDirectory } from './members.js';
import type { ModelContexts } from './model-contexts.js';
import { OneBotConnection } from './transport/onebot.js';
import { PersonalityUpdates } from './personality.js';
import { QQConnection } from './transport/qq.js';
import { QQLoginStore } from './qq-login.js';
import { Research } from './session/research.js';
import { options, type ControllerOptions, type LegacyOptions } from './controller-options.js';
import { StickerControl } from './stickers/control.js';
import { ArchiveControl } from './archive-control.js';
import { ToolSettings } from './tool-settings.js';
import { InterestSettings } from './interest-settings.js';

export { InputError };
export type { ControllerOptions } from './controller-options.js';

type Action = (body: unknown,deadline?:number) => void | Promise<void>;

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
  private readonly archives:ArchiveControl;
  readonly stickers:StickerControl;
  private readonly handlers: Map<string, Action>;
  private readonly config: Config;
  private readonly interest: InterestSettings;
  private readonly tools: ToolSettings;
  private readonly configEditable: boolean;
  private readonly models: ModelRouter;
  private readonly stopWatchingModels:()=>void;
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
    this.interest = new InterestSettings(config, configFile,()=>this.chat.archiveKeys().map(g=>g.scope));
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
    this.stopWatchingModels=models.onAvailability(({provider,code,retryInMs})=>{
      if (this.closing) return;
      this.chat.sync();
      events.record('log',retryInMs ? 'error' : 'system',provider+' · '+code+
        (retryInMs ? ' · 暂停 '+Math.ceil(retryInMs/1000)+' 秒，之后按需再试。' : ' · 等待下次请求验证恢复。'));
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
    const registry=tools ?? mainTools;
    this.tools=new ToolSettings(config.tools,configFile,()=>this.access.dialogues(true),
      ()=>registry.providerChoices({voice,drawings:this.drawings,webAgent}),registry);
    this.archives=new ArchiveControl(config,configFile,this.chat,events,()=>this.closing);
    this.chat.archive.maintain();
    this.stickers=new StickerControl(this.chat.stickers,()=>this.chat.archiveKeys(),()=>this.closing);
    this.chat.stickers.start();
    this.handlers = new Map<string, Action>(
      Object.entries({
        ...connectionActions(link, this.qq, this.onebot),
        ...drawingActions(this.drawings, this.drawTokens, events),
        ...personalityActions(this.personality, this.members, connection, this.access, events),
        ...profile.actions,
        ...this.archives.actions,
        ...this.stickers.actions,
        ...settingsActions(config,configFile,this.tools,this.interest,events),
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

  modelUnavailableAtStartup(hasSelection: boolean) {
    this.events.record('log','error',hasSelection
      ? '模型未就绪，请检查主回复和门控的模型配置与登录状态，修复后重启机器人。'
      : '无法建立 Pi 连接，请检查本地安装和模型配置，修复后重启机器人。');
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

  async action(name: string, body: unknown, deadline?:number) {
    const handler = this.handlers.get(name);
    if (!handler) throw new InputError('未知操作。');
    if (this.closing) throw new InputError('服务正在关闭。');
    // POSTs from separate tabs share the same order. Never poison the
    // next action if an earlier validation or write failed.
    const result = this.mutations.then(async () => {
      while (this.connection.phase === 'disconnecting' && this.cleanups.size) await Promise.all(this.cleanups);
      if (this.closing) throw new InputError('服务正在关闭。');
      await handler(body,deadline);
    });
    this.mutations = result.catch(() => {});
    await result;
  }

  retainedArchives(input: unknown) { return this.archives.retainedArchives(input); }
  groupMessages(input: unknown) { return this.archives.groupMessages(input); }

  async readImage(digest: string) {
    this.events.expireMedia();
    if (
      !this.images ||
      !this.events.entries.live.some((e) => e.images?.some((view) => view.digest === digest))
    )
      return;
    return this.images.read(digest).catch(() => undefined);
  }

  snapshot(includeMembers = true, cursor?:PollCursor) {
    return projectState({
      events:this.events,config:this.config,connection:this.connection,access:this.access,chat:this.chat,
      schedules:this.schedules,contexts:this.contexts,interest:this.interest,tools:this.tools,meter:this.meter,
      personality:this.personality,configEditable:this.configEditable,onebot:this.onebot,qq:this.qq,models:this.models,
      members:this.members,images:this.images,research:this.research,drawTokens:this.drawTokens,drawings:this.drawings,
    },includeMembers,cursor);
  }

  async drain() {
    this.closing = true;
    await Promise.all([this.chat.drain(), this.mutations]);
  }

  async shutdown() {
    // Do not run the user-facing disconnect action, which disables auto-login.
    this.closing = true;
    await this.mutations;
    this.stopWatchingModels();
    this.chat.archive.stopMaintenance();
    await Promise.all([this.disconnect(), ...this.cleanups]);
    await this.chat.stickers.close();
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
