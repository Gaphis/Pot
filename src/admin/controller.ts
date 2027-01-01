import { z } from 'zod';
import type { TransportContext } from './transport/context.js';
import { basename, dirname, join } from 'node:path';
import type { WebSocket } from 'ws';
import type { Config } from '../harness/contracts.js';
import { DrawingQueues } from '../harness/drawings.js';
import { loadTaskTypes } from '../harness/tasks/catalog.js';
import { toolModel,permitted } from '../harness/tool-policy.js';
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
import type { OneBotHandoff } from './runtime/ipc.js';
import { OneBotConnection } from './transport/onebot.js';
import { PersonalityUpdates } from './personality.js';
import { QQConnection } from './transport/qq.js';
import { QQLoginStore } from './qq-login.js';
import { Research } from './session/research.js';
import { options, type ControllerOptions, type LegacyOptions } from './controller-options.js';
import { StickerControl } from './stickers/control.js';
import { ArchiveControl } from './archive-control.js';
import { ToolSettings } from './tool-settings.js';
import { activitySpec } from '../shared/group-activity.js';
import { TurnIndex } from './turn-index.js';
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
  private readonly content?:ControllerOptions['content'];
  private readonly features?:ControllerOptions['features'];
  private readonly piNetwork?:ControllerOptions['piNetwork'];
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
      piNetwork,
      bridges,
      file,
      models,
      allowSend,
      initialUrl,
      privateOnly = false,
      images,
      content,
      features,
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
    events.trace=new TurnIndex(join(dir,'turns.local.json'),events.changed);
    this.config = config;
    this.interest = new InterestSettings(config, configFile,()=>this.chat.archiveKeys().map(g=>g.scope));
    this.configEditable = !!configFile;
    this.models = models;
    this.images = images;
    this.content=content;
    this.features=features;
    this.piNetwork=piNetwork;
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
      if (event?.status==='unchanged') return events.changed();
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
    },(id,status,unconfirmed)=>{
      events.trace?.scheduled(id,status,unconfirmed);
      events.changed();
    });
    this.schedules.configure(config.background.parallel);
    this.research = new Research(events, models, webAgent, web);
    const taskTypes=configFile ? loadTaskTypes(join(dirname(configFile),'task-agents.local.json')) : [];
    this.chat = new ChatSession({
      groupUsage:group=>this.meter.chatGroupUsage(group),
      taskTypes,
      content:content?.registry,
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
    this.stopWatchingModels=models.onAvailability(({bridge,provider,model,code,retryInMs})=>{
      if (this.closing) return;
      this.chat.sync();
      events.record('log',retryInMs ? 'error' : 'system',(bridge?bridge+'/':'')+provider+(model?'/'+model:'')+' · '+code+
        (retryInMs ? ' · 暂停 '+Math.ceil(retryInMs/1000)+' 秒，之后按需再试。' : ' · 等待下次请求验证恢复。'));
    });
    const link: TransportContext = {
      state: connection,
      access: this.access,
      chat: this.chat,
      events,
      disconnect: (reason, resume) => this.disconnect(reason, resume),
    };
    this.qq = new QQConnection(link, new QQLoginStore(dir),()=>config.qqMarkdownCards);
    this.onebot = new OneBotConnection(link, file, initialUrl);
    const profile = profileActions(this.profiles, this.access, models, events);
    this.profileDetail = profile.profileDetail;
    const registry=tools ?? mainTools;
    this.tools=new ToolSettings(config.tools,configFile,()=>this.access.dialogues(true),
      ()=>registry.providerChoices({voice,drawings:this.drawings,webAgent}),registry,()=>models.mainModelKey,taskTypes,()=>models.taskModelKey,()=>this.chat.live?.agents.refresh());
    this.archives=new ArchiveControl(config,configFile,this.chat,events,()=>this.closing);
    this.chat.archive.maintain();
    this.stickers=new StickerControl(this.chat.stickers,()=>this.chat.archiveKeys(),()=>this.closing);
    this.chat.stickers.start();
    this.handlers = new Map<string, Action>(
      Object.entries({
        ...connectionActions(link, this.qq, this.onebot),
        ...(bridges && {'bridge-settings':(body:unknown,deadline?:number)=>bridges.change(body,deadline)}),
        ...(piNetwork && {'pi-network':(body:unknown)=>{
          piNetwork.save(body);
          events.record('log','system','已保存 Pi 网络配置。');
        }}),
        ...drawingActions(this.drawings, this.drawTokens, events),
        ...personalityActions(this.personality, this.members, connection, this.access, events),
        ...profile.actions,
        ...this.archives.actions,
        'activity-create':(body:unknown)=>{
          const {group,spec}=z.strictObject({group:z.string(),spec:activitySpec}).parse(body);
          const room=this.access.dialogues().find(row=>row.key===group && row.reply && row.kind==='group');
          if (!room || !this.chat.activityEnabled || !permitted(config.tools,room.groupId,'group_activity',toolModel(models)))
            throw new InputError('请先为 OneBot 群开启回复和群活动工具。');
          this.chat.activities.create(room.groupId,spec);
        },
        'activity-close':(body:unknown)=>{
          const {group,id}=z.strictObject({group:z.string(),id:z.string().regex(/^[a-f0-9]{8}$/)}).parse(body);
          const room=this.access.dialogues().find(row=>row.key===group && row.read && row.kind==='group');
          if (!room || !this.chat.activityEnabled) throw new InputError('群活动不可用。');
          this.chat.activities.closeActivity(room.groupId,id);
        },
        'watch-create':(body:unknown)=>{
          const {group,...settings}=z.strictObject({group:z.string(),url:z.string(),title:z.string(),minutes:z.int()}).parse(body);
          const room=this.access.watchTargets().find(row=>row.key===group && row.reply);
          if (!room || !webAgent?.available(true) || !permitted(config.tools,room.groupId,'page_watch',toolModel(models)))
            throw new InputError('请先启用此会话的网页订阅和联网能力。');
          this.schedules.subscribe(room.groupId,settings);
        },
        'watch-cancel':(body:unknown)=>{
          const {group,id}=z.strictObject({group:z.string(),id:z.string().regex(/^[a-f0-9]{10}$/)}).parse(body);
          const room=this.access.watchTargets().find(row=>row.key===group && row.read);
          if (!room) throw new InputError('会话不可用。');
          this.schedules.unsubscribe(room.groupId,id);
        },
        'background-retry-close':(body:unknown)=>{
          z.strictObject({}).parse(body);
          if (!this.chat.connectionBudget.retryClosing()) throw new InputError('没有待重试的连接。');
          events.record('log','system','正在重新关闭未确认的外部连接。');
        },
        'background-cancel':(body:unknown)=>{
          const {id}=z.strictObject({id:z.string().regex(/^[a-f0-9]{12}$/)}).parse(body);
          if (!this.chat.live?.delegations.cancelFromConsole(id)) throw new InputError('任务已完成或已进入发送阶段。');
          events.record('log','system','已取消后台任务。');
        },
        ...this.stickers.actions,
        ...(features && {'feature-settings':(body:unknown)=>{features.save(body);this.chat.updateLimits();events.changed();}}),
        ...(content && {
          'content-senders':(body:unknown)=>{content.senders(body);events.changed();},
          'content-options':(body:unknown)=>{content.options(body);events.changed();},
          'content-service':(body:unknown)=>{content.service(body); events.changed();},
          'content-settings':(body:unknown)=>{content.save(body); events.changed();},
          'content-reload':()=>{content.reload(); events.changed();},
        }),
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

  restore(startup = true, session?:OneBotHandoff, publish?:(session?:OneBotHandoff)=>void) {
    if (publish) this.onebot.handoff=publish;
    if (session) return this.onebot.restore(session);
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

  bridgeStatus(connected: boolean, web?: WebLookup, id='pi') {
    this.research.web = web;
    this.chat.sync();
    this.events.record(
      'log',
      connected ? 'system' : 'error',
      id==='routes' ? '模型桥分配已更新。' : (id==='pi'?'Pi':id) +
        (connected ? ' 模型桥已重新连接，已核对角色和会话权限。' : ' 模型桥已断开，受影响的角色暂不可用。'),
    );
  }

  async action(name: string, body: unknown, deadline?:number, commandId?:number) {
    const handler = this.handlers.get(name);
    if (!handler) throw new InputError('未知操作。');
    if (this.closing) throw new InputError('服务正在关闭。');
    // POSTs from separate tabs share the same order. Never poison the
    // next action if an earlier validation or write failed.
    const result = this.mutations.then(async () => {
      while (this.connection.phase === 'disconnecting' && this.cleanups.size) await Promise.all(this.cleanups);
      if (this.closing) throw new InputError('服务正在关闭。');
      await handler(body,deadline);
      if (!this.access.official && (name==='connect' || name==='send-mode')) this.onebot.publish(commandId);
    });
    this.mutations = result.catch(() => {});
    await result;
  }

  retainedArchives(input: unknown) { return this.archives.retainedArchives(input); }
  activityHistory(input:unknown) {
    const {group,before}=z.strictObject({group:z.string(),before:z.int().positive().optional()}).parse(input);
    const room=this.access.dialogues().find(row=>row.key===group && row.kind==='group' && row.read);
    if (!room || !this.chat.activityEnabled) throw new InputError('群活动不可用。');
    return this.chat.activities.history(room.groupId,before);
  }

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

  shortPreview() {return this.events.shortPreview(this.chat.archiveKeys().map(g=>g.scope));}

  gateSamples() {
    return this.events.gateSamples(this.chat.archiveKeys().map(g=>g.scope));
  }

  snapshot(includeMembers = true, cursor?:PollCursor,includePlugins=includeMembers) {
    return projectState({
      events:this.events,config:this.config,connection:this.connection,access:this.access,chat:this.chat,
      piNetwork:this.piNetwork,
      schedules:this.schedules,contexts:this.contexts,interest:this.interest,tools:this.tools,content:this.content,features:this.features,meter:this.meter,
      personality:this.personality,configEditable:this.configEditable,onebot:this.onebot,qq:this.qq,models:this.models,
      members:this.members,images:this.images,research:this.research,drawTokens:this.drawTokens,drawings:this.drawings,
    },includeMembers,cursor,includePlugins);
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
    this.chat.ledger.close();
    this.chat.activities.close();
    await this.chat.stickers.close();
    await this.drawings.idle();
    await this.schedules.close();
    await this.meter.close();
    await this.events.trace?.close();
  }

  async disconnect(reason = '', resume?: () => void) {
    this.resume = resume;
    this.connection.stop(reason, resume ? 'retrying' : 'disconnecting');
    this.qq.close();
    this.onebot.close(!!resume || this.closing);
    this.access.disconnect(!!resume);
    const stopped = this.chat.stop(!!resume);
    this.events.record('log', reason ? 'error' : 'system', reason || '已停止连接。');
    const cleanup = stopped.then(async () => {
      await Promise.all([this.contexts?.flush(), this.members.flush(), this.meter.flush(), this.events.trace?.flush()]);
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
