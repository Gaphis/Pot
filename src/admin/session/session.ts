import { BridgeError } from '../../bridge/protocol.js';
import type { Config, Message, OutputAdapter, VoiceProvider } from '../../harness/contracts.js';
import type { DrawingQueues } from '../../harness/drawings.js';
import { GroupArchive, isGroup } from '../../harness/group-archive.js';
import { Harness } from '../../harness/harness.js';
import { MentionAgent } from '../../harness/mention.js';
import type { ModelRouter } from '../../harness/models.js';
import type { ScheduledTasks } from '../../harness/scheduled-tasks.js';
import { InMemoryMessages } from '../../harness/services.js';
import type { QQSender } from '../../plugin/qq/gateway.js';
import type { QQImage } from '../../plugin/qq/images.js';
import type { Connection, History } from '../transport/lifecycle.js';
import type { ConversationAccess } from '../transport/access.js';
import type { DrawTokens } from '../draw-tokens.js';
import { gateLabel, type AdminEvents } from '../events.js';
import type { ImageCache } from '../images.js';
import type { MemberDirectory } from '../members.js';
import { MessageIngress } from './ingress.js';
import type { ModelContexts } from '../model-contexts.js';
import type { PersonalityUpdates } from '../personality.js';
import { hash } from '../profile-store.js';
import { ProfileManager } from '../profiles.js';
import type { Research } from './research.js';
import { SessionMedia } from './media.js';

interface SessionOptions {
  config: Config;
  memoryRoot: string;
  models: ModelRouter;
  events: AdminEvents;
  access: ConversationAccess;
  connection: Connection;
  images?: ImageCache;
  voice?: VoiceProvider;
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
  private readonly media: SessionMedia;
  private readonly inbox: MessageIngress;
  readonly profiles: ProfileManager;
  readonly archive: GroupArchive;

  constructor(private readonly options: SessionOptions) {
    const { access, events, models, drawTokens, images, config, memoryRoot, members, drawings, personality } =
      options;
    this.archive = new GroupArchive(memoryRoot, group => this.readableGroup(group), () =>
      events.record('log', 'error', '群消息记录写入失败，请检查本机存储。聊天仍可继续。'), config.groupArchive.retentionDays);
    if (images) images.onOriginal = (m, id, digest) => this.archive.image(m, id, digest);
    this.media = new SessionMedia(
      images,
      drawTokens,
      events,
      () => this.host,
      (group) => access.allowedReply(group),
    );
    this.profiles = new ProfileManager(memoryRoot, config.profileRefresh, models, {
      host: () => this.host,
      groups: () => access.activeGroups(),
      canRead: (group) => access.canRead(group),
      report: (text) => events.record('log', 'system', text),
      changed: events.changed,
    });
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

  recordVoice(message: Message) {
    this.archive.receive(message);
  }

  get voiceEnabled() {
    return this.options.access.official && !!this.options.voice && this.options.voice.available?.() !== false;
  }

  get live() {
    return this.host;
  }
  get history(): History | undefined {
    if (!this.host) return;
    const { messages, gateHistories, mainHistories } = this.host;
    return { messages, gateHistories, mainHistories };
  }

  receive(message: Message, sources?: QQImage[], sender?: QQSender) {
    if (this.host) this.inbox.receive(this.host, message, sources, sender, this.draining);
  }

  async drain() {
    this.draining = true;
    this.profiles.pause();
    this.options.schedules.pause();
    await Promise.all([this.host?.flush(), this.options.schedules.idle()]);
  }

  withdraw(group:string,id:string,user:string) {
    const {access,contexts,events}=this.options;
    if (!this.host || !(access.official ? access.canRead(group) : this.destinations.includes(group))) return;
    this.archive.withdraw(group,id);
    this.host.withdraw(group,id,user);
    if (access.managed) this.profiles.withdraw(group,id);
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
    const canReply = (id: string): boolean => this.host === host && access.allowedReply(id);
    const host: Harness = new Harness(config, {
      archive: this.archive,
      archivedImages: images?.archivedImages.bind(images),
      messages: history?.messages ?? new InMemoryMessages(256),
      gateHistories: history?.gateHistories,
      mainHistories: history?.mainHistories,
      models,
      drawings,
      tools:this.options.tools,
      voice: official ? this.options.voice : undefined,
      onVoiceFallback: (group,reason) => events.record('log','note',
        gateLabel(group) + ' · 语音转文字回复 · ' + reason),
      drawingImages: images,
      schedules,
      onlineSince: () => connection.onlineSince,
      mentions: new MentionAgent(
        models,
        config,
        contexts ? (group) => contexts.open(group, 'mention') : undefined,
        (group, mode, count, reason) =>
          events.record(
            'live',
            'note',
            [
              '@ 关联抽取',
              gateLabel(group),
              mode === 'analyzed' ? '相关发言 ' + count + ' 条' : (reason ?? '抽取失败') + '，使用近期原文 ' + count + ' 条',
            ].join(' · '),
          ),
      ),
      openHistory: contexts?.open.bind(contexts),
      profiles: managed ? this.profiles : undefined,
      profileEnabled: (group) => access.canRead(group),
      profileHint: (m) => this.profiles.suggest(m),
      personality: (message) => personality?.permit(message),
      gateOnly: (group) => (access.gateOnly(group) ? gateLabel(group) : undefined),
      canReply,
      canDraw: canReply,
      ...research.forSession(official, canReply),
      repeatImage:
        official && images
          ? async (message, signal) => {
              if (canReply(message.groupId)) return this.media.repeat(message, signal);
            }
          : undefined,
      inspect:
        official && images
          ? async (current, plan, signal) => {
              if (!canReply(current.groupId)) return { status: 'unavailable', basis: '会话不允许回复' };
              if (!models.roleReady('detail')) return { status: 'unavailable', basis: '原图模型未就绪' };
              return this.media.inspect(current, plan, signal);
            }
          : undefined,
      onReview: code => events.record('log',code==='unavailable' ? 'note' : 'error',{
        credentials:'出站检查已拦截 · 疑似凭据', privacy:'出站检查已拦截 · 敏感个人信息',
        garbled:'出站检查已拦截 · 乱码', unavailable:'出站检查不可用 · 已按设置放行',
      }[code]),
      onProgress: events.changed,
      onDecision: events.onDecision,
      onSkip: events.onSkip,
      onTask: (task) => {
        if (this.host === host && task.state === 'failed' && !models.ready && !models.recovering) {
          access.sending = access.monitoring = false;
          schedules.bind([]);
          void host.stop();
        }
        events.task(task);
      },
      output: {
        send: async (reply, signal) => {
          const transport = this.adapter;
          if (!transport || signal.aborted || !canReply(reply.groupId))
            throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
          events.counts.replies++;
          events.changed();
          let delivered;
          let voiceFallback = false;
          try {
            delivered = await transport.send(reply, signal);
          } catch (error) {
            const audio = reply.segments[0];
            // These failures happen before /messages. A missing or ambiguous
            // final QQ receipt must never result in a second delivery.
            if (!official || audio?.type !== 'voice' || !audio.transcript || signal.aborted ||
                !canReply(reply.groupId) || this.adapter !== transport ||
                !(error instanceof BridgeError) || !['QQ_VOICE_FORMAT','QQ_VOICE_UPLOAD'].includes(error.code)) throw error;
            events.record('log','note',gateLabel(reply.groupId) + ' · 语音转文字回复 · ' + error.code);
            voiceFallback = true;
            reply = {...reply,segments:[{type:'text',text:audio.transcript}]};
            delivered = await transport.send(reply,signal);
          }
          const receipt = this.host === host && this.adapter === transport
            ? this.archive.sent(reply, delivered) : delivered;
          if (official && receipt?.reference && !signal.aborted) {
            await this.media.remember(reply, receipt, () => !signal.aborted && canReply(reply.groupId));
          }
          events.counts.sent++;
          const text = reply.segments.map(seg => seg.type === 'text' ? seg.text :
            seg.type === 'voice' ? seg.transcript ?? '〔语音〕' : '〔附件〕').join(' ');
          const action = reply.repeat ? '自动复读' : reply.segments.some(s=>s.type==='voice') ? '已发送语音' : '已发送';
          events.record('live', 'bot', text, managed ? action + ' · ' + gateLabel(reply.groupId) : action);
          return voiceFallback && receipt ? {...receipt,voiceFallback:true as const} : receipt;
        },
      },
    });
    this.host = host;
    this.sync();
  }

  sync() {
    const { access, connection, schedules } = this.options;
    access.sync();
    if (access.managed) this.profiles.sync();
    if (!this.host || !connection.identity || connection.phase !== 'online') return schedules.bind([],undefined,connection.phase==='retrying');
    const groups = access.official ? access.knownGroups() : this.destinations;
    schedules.bind(
      groups.filter((g) => !access.isBlocked(g) && access.allowedReply(g)),
      this.host.runScheduled.bind(this.host),
      this.options.models.recovering,
    );
  }

  forgetSchedules(groupId: string) {
    this.options.schedules.forget(groupId);
  }

  cancelGroups(matches: (group: string) => boolean) {
    (this.host ?? this.paused)?.cancelGroups(matches);
  }

  forget(groupId: string) {
    this.archive.close(groupId);
    this.forgetSchedules(groupId);
    this.options.contexts?.forget(groupId);
    (this.host ?? this.paused)?.forget(groupId);
    this.media.quotes.forget(groupId);
  }

  async stop(reconnecting: boolean) {
    this.options.schedules.bind([],undefined,reconnecting);
    this.profiles.stop();
    this.archive.close();
    this.options.drawTokens.close();
    if (!reconnecting) this.media.quotes.forget();
    const host = this.host ?? this.paused;
    this.adapter = undefined;
    this.host = undefined;
    this.paused = reconnecting ? host : undefined;
    this.destinations = [];
    if (this.paused) this.options.drawings.pause();
    const stopped = host?.stop(reconnecting);
    if (!reconnecting) this.options.drawings.resume();
    await stopped;
  }
}
