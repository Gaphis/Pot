import { Activities } from '../../harness/activities.js';
import { currentTurnId } from '../../harness/turn.js';
import { join } from 'node:path';
import { ConnectionBudget } from '../../harness/tasks/connections.js';
import { TaskLedger } from '../../harness/tasks/ledger.js';
import { sourceKey } from '../../shared/storage.js';
import { ModelNotices } from './model-notices.js';
import { SessionDocuments } from '../../harness/documents/store.js';
import { downloadDocument } from '../../plugin/qq/images.js';
import type { HarnessPorts } from '../../harness/ports.js';
import { StickerLibrary } from '../../harness/stickers/library.js';
import { toolModel, permitted } from '../../harness/tool-policy.js';
import { sessionDelivery } from './delivery.js';
import type { Config, Message, OutputAdapter, VoiceProvider } from '../../harness/contracts.js';
import type { DrawingQueues } from '../../harness/drawings.js';
import { GroupArchive, isGroup } from '../../harness/group-archive.js';
import { Harness } from '../../harness/harness.js';
import type { ModelRouter } from '../../harness/models.js';
import type { ScheduledTasks } from '../../harness/scheduled-tasks.js';
import { InMemoryMessages } from '../../harness/services.js';
import type { SenderInfo, ImageSource } from '../../shared/channel.js';
import type { Connection, History } from '../transport/lifecycle.js';
import type { ConversationAccess } from '../transport/access.js';
import type { DrawTokens } from '../draw-tokens.js';
import { gateLabel, type AdminEvents } from '../events.js';
import type { ImageCache } from '../images.js';
import type { MemberDirectory } from '../members.js';
import { MessageIngress } from './ingress.js';
import type { ModelContexts } from '../model-contexts.js';
import type { PersonalityUpdates } from '../personality.js';
import { hash } from '../../shared/storage.js';
import { ProfileManager } from '../profiles.js';
import type { Research } from './research.js';
import { SpeechInput } from './speech.js';
import { SessionMedia } from './media.js';

interface SessionOptions {
  groupUsage?:HarnessPorts['groupUsage'];
  config: Config;
  memoryRoot: string;
  models: ModelRouter;
  events: AdminEvents;
  access: ConversationAccess;
  connection: Connection;
  images?: ImageCache;
  content?:import('../../harness/content/registry.js').ContentRegistry;
  voice?: VoiceProvider;
  taskTypes:readonly import('../../harness/tasks/api.js').TaskType[];
  tools?: import('../../harness/main-tools.js').MainToolRegistry;
  contexts?: ModelContexts;
  schedules: ScheduledTasks;
  members: MemberDirectory;
  drawings: DrawingQueues;
  drawTokens: DrawTokens;
  personality?: PersonalityUpdates;
  research: Research;
}

// Only an automatic retry of the verified session may resume a paused host.
export class ChatSession {
  private host?: Harness;
  private paused?: Harness;
  private adapter?: OutputAdapter;
  private destinations: string[] = [];
  private draining = false;
  private readonly notices = new ModelNotices();
  private readonly media: SessionMedia;
  private readonly inbox: MessageIngress;
  readonly activities:Activities;
  get activityEnabled() {return !!this.adapter?.groupActivities;}
  readonly profiles: ProfileManager;
  readonly archive: GroupArchive;
  readonly stickers: StickerLibrary;
  readonly ledger:TaskLedger;
  readonly connectionBudget:ConnectionBudget;

  constructor(private readonly options: SessionOptions) {
    const { access, events, models, drawTokens, images, config, memoryRoot, members, drawings, personality } =
      options;
    this.activities=new Activities(join(memoryRoot,'activities.sqlite'),events.changed);
    this.connectionBudget=new ConnectionBudget(config.background,events.changed);
    this.ledger=new TaskLedger(join(memoryRoot,'background-tasks.sqlite'),options.contexts,
      ()=>events.record('log','error','后台任务状态未写入，请检查本机存储。'));
    this.archive = new GroupArchive(memoryRoot, group => this.readableGroup(group), () =>
      events.record('log', 'error', '群消息记录写入失败，请检查本机存储。聊天仍可继续。'), config.groupArchive.retentionDays);
    if (images) images.onOriginal = (m, id, digest) => this.archive.image(m, id, digest);
    this.stickers=new StickerLibrary(memoryRoot,events.changed,
      ()=>events.record('log','error','表情包读写失败，请检查素材、磁盘和图像组件。'));
    this.media = new SessionMedia(
      images,
      drawTokens,
      events,
      () => this.host,
      (group) => access.allowedReply(group),
      (host,message,bytes,result)=>{
        if (!images) return;
        const currentReviewer=images.reviewGuard();
        this.stickers.learn(message,bytes,result,()=>
          currentReviewer() && this.host===host && access.allowedReply(message.groupId) &&
          permitted(config.tools,message.groupId,'reply_sticker',toolModel(models)) &&
          permitted(config.tools,message.groupId,'inspect_image',toolModel(models)) &&
          !this.archive.recalled(message.groupId,message.id),
          (digest,valid)=>host.reviewMedia(message,async signal=>{
            if (valid()) return images.reviewSticker(message,digest,signal,valid);
          }));
      },
      options.content && new SpeechInput(options.content),
    );
    this.profiles = new ProfileManager(memoryRoot, config.profileRefresh, models, {
      host: () => this.host,
      groups: () => !access.official && !access.sending ? [] : access.activeGroups(),
      canRead: (group) => access.canRead(group),
      resolveMember:(group,name)=>members.resolveProfile(group,name),
      report: (text) => events.record('log', 'system', text),
      changed: events.changed,
    });
    this.archive.onReplayBlocked=(group,blocked)=>options.schedules.holdForRecall(group,blocked);
    this.archive.onHidden=(group,sources,owner)=>{
      events.forgetSamples(gateLabel(group));
      const live=this.host?.purgeSources(group,sources)??[];
      try {this.activities.withdraw(group,sources);} catch {return false;}
      const journal=this.ledger.revoke(group,sources);
      const stickers=this.stickers.withdrawSources(group,sources);
      const timers=options.schedules.withdrawLinked(group,sources,live,owner);
      const profiles=access.managed || !access.official ? this.profiles.withdrawSources(group,sources) : undefined;
      options.contexts?.invalidateSaved(group);
      return journal && stickers && timers!==false && profiles!==false;
    };
    this.inbox = new MessageIngress({
      access,
      events,
      members,
      drawings,
      personality,
      profiles: this.profiles,
      archive: this.archive,
      media: this.media,
      ready: () => models.ready,
    });
  }

  private readableGroup(group: string) {
    const {access, connection} = this.options;
    if (!this.host || connection.phase !== 'online' || !isGroup(group) || access.isBlocked(group)) return false;
    if (access.managed) return access.canRead(group);
    if (access.privateOnly) return false;
    return access.official ? access.has(group) : this.destinations.includes(group);
  }

  archiveGroups() {
    const {access} = this.options;
    return (access.official ? access.knownGroups() : this.destinations).filter(id => this.readableGroup(id));
  }

  archiveKeys() {
    return this.archiveGroups().map(group => ({
      key: hash(group), scope: gateLabel(group),
      label: this.options.access.managed ? undefined : '群 ' + group.split(':').at(-1),
    }));
  }

  queueStatus() {
    const host=this.host??this.paused;
    if (host) return host.queueStatus();
    const pool=this.connectionBudget;
    if (!pool.size) return;
    const {parallel,external,media}=this.options.config.background;
    const empty=(limit:number)=>({running:0,waiting:0,limit});
    return {accepted:0,connections:pool.size,unconfirmedCloses:pool.unconfirmedCloses,
      ordinary:empty(parallel),external:empty(external),media:empty(media)};
  }

  updateLimits() {
    (this.host??this.paused)?.updateLimits();
    this.options.schedules.configure(this.options.config.background.parallel);
  }

  get audioStats() { return this.media.speech?.snapshot(); }

  get voiceEnabled() {
    return (this.options.access.official || !!this.adapter) && (!this.options.content || !!this.options.content.sender('audio')) && !!this.options.voice && this.options.voice.available?.() !== false;
  }

  get live() {
    return this.host;
  }
  get history(): History | undefined {
    if (!this.host) return;
    const { messages, gateHistories, mainHistories } = this.host;
    return { messages, gateHistories, mainHistories };
  }

  receive(message: Message, sources?: ImageSource[], sender?: SenderInfo) {
    if (this.host) this.inbox.receive(this.host, message, sources, sender, this.draining);
  }

  async drain() {
    this.draining = true;
    this.profiles.pause();
    this.options.schedules.pause();
    await Promise.all([this.host?.flush(), this.options.schedules.idle()]);
    await this.stickers.idle();
  }

  withdraw(group:string,id:string,user:string) {
    const {access,contexts,events}=this.options;
    if (!this.host || !(access.official ? access.canRead(group) : this.destinations.includes(group))) return;
    const archived=this.archive.withdraw(group,id,user);
    const removed=this.host.withdraw(group,id,user);
    const unarchived=[...removed].map(message=>sourceKey(group,message)).filter(key=>!archived?.has(key));
    if (unarchived.length) {
      this.stickers.withdrawSources(group,unarchived);
      this.ledger.revoke(group,unarchived);
      if (access.managed || !access.official) this.profiles.withdrawSources(group,unarchived);
    }
    void contexts?.flush();
    events.record('log','note',gateLabel(group)+' · 收到撤回通知，已停止关联任务。');
  }

  start(adapter: OutputAdapter, history?: History, destinations: string[] = []) {
    const {
      config,
      access,
      connection,
      models,
      events,
      contexts,
      images,
      drawings,
      personality,
      schedules,
      research,
    } = this.options;
    const { official, managed } = access;
    this.destinations = destinations;
    if (!official) access.setOneBotRooms(destinations);
    this.adapter = adapter;
    const paused = this.paused;
    this.paused = undefined;
    if (paused && history?.messages === paused.messages) {
      this.host = paused;
      this.sync();
      drawings.resume();
      return;
    }
    if (paused) {
      void paused.stop();
      drawings.resume();
    }
    const canReply = (id: string): boolean =>
      this.host === host && connection.phase==='online' && access.replyGranted(id);
    const output = sessionDelivery({
      content:this.options.content,
      adapter:()=>this.host===host ? this.adapter : undefined,
      canReply,archive:this.archive,media:this.media,events,official,managed,
    });
    const onReview:NonNullable<HarnessPorts['onReview']> = code =>
      events.record('log',code==='unavailable' ? 'note' : 'error',{
        credentials:'出站检查已拦截 · 疑似凭据', privacy:'出站检查已拦截 · 敏感个人信息',
        garbled:'出站检查已拦截 · 乱码', unavailable:'出站检查不可用 · 已按设置放行',
      }[code]);
    const host: Harness = new Harness(config, {
      groupUsage:this.options.groupUsage,
      archive: this.archive,
      activities:adapter.groupActivities?this.activities:undefined,
      archivedImages: images?.archivedImages.bind(images),
      messages: history?.messages ?? new InMemoryMessages(256),
      gateHistories: history?.gateHistories,
      mainHistories: history?.mainHistories,
      models,
      drawings,
      connectionBudget:this.connectionBudget,ledger:this.ledger,tools:this.options.tools,taskTypes:this.options.taskTypes,
      voice: this.options.voice,
      canSendMedia:kind=>!this.options.content || !!this.options.content.sender(kind),
      stickers:this.stickers,
      documents:new SessionDocuments(downloadDocument,Date.now,this.options.content),
      onVoiceFallback: (group,reason) => events.record('log','note',
        gateLabel(group) + ' · 语音转文字回复 · ' + reason),
      drawingImages: images,
      schedules,
      onlineSince: () => connection.onlineSince,
      openHistory: contexts?.open.bind(contexts),
      profiles: managed || !official ? this.profiles : undefined,
      profileEnabled: (group) => access.canRead(group),
      profileHint: (m) => this.profiles.suggest(m),
      personality: (message) => personality?.permit(message),
      gateOnly: (group) => (access.gateOnly(group) ? gateLabel(group) : undefined),
      canReply,
      canDraw:group=>canReply(group) && (!this.options.content || !!this.options.content.sender('image')),
      ...research.forSession(official || destinations.length>0, canReply),
      cachedEcho: images ? async (group,digest)=>canReply(group) ? (await images.read(digest)).bytes : undefined : undefined,
      repeatImage:
        images
          ? async (message, signal) => {
              if (canReply(message.groupId) && (!this.options.content || this.options.content.sender('image')))
                return this.media.repeat(message, signal);
            }
          : undefined,
      inputReady:kind=>{
        if (!this.options.content?.get(kind)) return;
        return kind==='image' ? !!images?.imageReady() : !!this.media.speech?.enabled();
      },
      detailReady:()=>!!images?.detailReady(),
      inspect:
        images
          ? async (current, plan, signal,sessionScope) => {
              if (!canReply(current.groupId)) return { status: 'unavailable', basis: '会话不允许回复' };
              if (!images.detailReady()) return { status: 'unavailable', basis: '原图解析器未就绪' };
              return this.media.inspect(current, plan, signal,sessionScope);
            }
          : undefined,
      onReview,
      onProgress: events.changed,
      onDecision: events.onDecision,
      onSilent:()=>events.trace?.silent(currentTurnId()),
      onTurnNote: note=>events.record('live','note',note),
      onSkip: events.onSkip,
      onRepeatFailure: group=>events.record('log','error',gateLabel(group)+' · 复读未确认发送，继续处理同批其他消息。'),
      onTask: task=>events.task(task),
      output,
      notifyModelUnavailable:this.notices.forSession(config,{
        models,output,onReview,events,canReply:group=>!this.draining && canReply(group),
        recalled:(group,id)=>this.archive.recalled(group,id),
      }),
    });
    this.host = host;
    this.sync();
  }

  sync() {
    const { access, connection, schedules } = this.options;
    access.sync();
    // A Pi reassignment may have retired the previous provider's cooldown.
    this.host?.background.recheckMemory();
    if (access.managed || !access.official) this.profiles.sync();
    if (!this.host || !connection.identity || connection.phase !== 'online') return schedules.bind([],undefined,connection.phase==='retrying');
    const groups = access.official ? access.knownGroups() : this.destinations;
    const granted=groups.filter(group=>!access.isBlocked(group));
    for (const group of granted) this.archive.replay(group);
    schedules.bind(
      granted.filter(g=>access.replyGranted(g)),
      this.host.runScheduled.bind(this.host),
      false,
      this.options.models.roleReady('main'),
    );
  }

  forgetSchedules(groupId: string) {
    this.options.schedules.forget(groupId);
  }

  cancelGroups(matches: (group: string) => boolean) {
    this.media.speech?.clear(matches);
    (this.host ?? this.paused)?.cancelGroups(matches);
  }

  forget(groupId: string) {
    this.options.events.forgetSamples(gateLabel(groupId));
    this.archive.close(groupId);
    this.ledger.revoke(groupId);
    this.forgetSchedules(groupId);
    this.options.contexts?.forget(groupId);
    (this.host ?? this.paused)?.forget(groupId);
    this.media.speech?.clear(group=>group===groupId);
    this.media.quotes.forget(groupId);
  }

  async stop(reconnecting: boolean) {
    this.options.schedules.bind([],undefined,reconnecting);
    this.profiles.stop();
    this.archive.close();
    this.options.drawTokens.close();
    if (!reconnecting) {
      this.media.speech?.clear();
      this.media.quotes.forget();
    }
    const host = this.host ?? this.paused;
    this.adapter = undefined;
    this.host = undefined;
    this.paused = reconnecting ? host : undefined;
    this.destinations = [];
    if (this.paused) this.options.drawings.pause();
    const stopped = host ? host.stop(reconnecting) : this.connectionBudget.closed();
    if (!reconnecting) this.options.drawings.resume();
    await stopped;
  }
}
