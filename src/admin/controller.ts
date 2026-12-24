import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { BridgeError, maxImageBatch } from '../bridge/protocol.js';
import { isImage, type Detail, type Finding } from '../harness/image-query.js';
import type { WebAgent, WebLookup, SearchLog } from '../harness/web.js';
import { safeText } from '../plugin/qq/transcript.js';
import { OneBot } from '../plugin/onebot11/index.js';
import { account, settings } from '../plugin/onebot11/codec.js';
import { MentionAgent,mentionContextTokens } from '../harness/mention.js';
import { Harness } from '../harness/harness.js';
import { ScheduledTasks } from '../harness/scheduled-tasks.js';
import { parseCommand, redactPrivateCommands, type DrawAccess } from '../harness/commands.js';
import { DrawingQueues, type DrawingProviders } from '../harness/drawings.js';
import { DrawTokens } from './draw-tokens.js';
import { ModelRouter } from '../harness/models.js';
import { UsageMeter } from '../harness/usage.js';
import { InMemoryMessages, type MessageStore } from '../harness/services.js';
import type { Config, Message, OutputAdapter } from '../harness/contracts.js';
import { QQGateway, accessSchema, credentialsSchema, type Credentials, type Peer, type QQSender, type ReceiveScope, type QQSession } from '../plugin/qq/gateway.js';
import { probeQQ, qqAgent, qqProxy, saveProxy } from '../network/qq.js';
import { retryDelay } from '../network/retry.js';
import type { ImageCache, ImageView } from './images.js';
import type { QQImage } from '../plugin/qq/images.js';
import { QuoteIndex } from '../plugin/qq/references.js';
import { ProfileManager } from './profiles.js';
import { atomicText, hash } from './profile-store.js';
import { MemberDirectory,memberKey } from './members.js';
import { PersonalityUpdates,type PersonalityRuntime } from './personality.js';
import { QQLoginStore } from './qq-login.js';
import type { ModelContexts } from './model-contexts.js';

const ids = z.array(account).max(64).transform(list => [...new Set(list)]);
const options = z.strictObject({
  mode: z.enum(['forward', 'reverse']),
  url: settings.shape.url.refine(value => {
    const u = new URL(value);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !!u.port;
  }),
  groups: ids, friends: ids,
});
const connection = options.extend({ token: z.string().max(512).regex(/^[!-~]*$/) });
type Nested = { rows: NonNullable<Message['embedded']>; clipped: boolean; attachments:{path:string; kind:string}[] };
type Entry = { search?:SearchLog; check?:Detail; nested?:Nested; time: number; type: string; text: string; label: string; images?: ImageView[] };
type Phase = 'idle' | 'waiting' | 'pairing' | 'connecting' | 'checking' | 'online' | 'retrying' | 'error';
type OneBotSession = {
  token: string;
  attempt: number;
  user?: string;
  sending: boolean;
  history?: Pick<Harness, 'messages' | 'gateHistories' | 'mainHistories'>;
};
type Identity = { id: string; name: string };
const modeSchema=z.strictObject({read:z.boolean(),reply:z.boolean()});
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const qqPrefs = accessSchema.safeExtend({ appId: credentialsSchema.shape.appId,
  permissions:z.record(digest,modeSchema).optional() });
const peerKey=z.strictObject({appId:credentialsSchema.shape.appId,kind:z.enum(['group','friend']),
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)});
const profileKey=z.strictObject({group:digest,key:digest});

// Stable label for per-group usage without writing raw QQ identifiers to the usage file.
function gateLabel(groupId: string) {
  return createHash('sha256').update(groupId).digest('hex').slice(0, 12);
}

export class InputError extends Error {}

export class Controller {
  private socket?: WebSocket;
  private timer?: NodeJS.Timeout;
  private onebot?: OneBotSession;
  private live?: Harness;
  private readonly config: Config;
  private readonly file: string;
  private readonly models: ModelRouter;
  readonly meter: UsageMeter;
  private readonly allowSend: boolean;
  private readonly privateOnly: boolean;
  private phase: Phase = 'idle';
  private onlineSince=0;
  private detail = '';
  private identity?: Identity;
  private prefs: z.infer<typeof options>;
  private sending = false;
  private monitoring = false;
  private readonly scopes = new Map<string, ReceiveScope>();
  private readonly groupNames = new Map<string, {name?:string; refreshAt:number}>();
  private readonly decisions = new Map<string, { passed: number; skipped: number; messages: number }>();
  // Remember IDs for deduplication without adding receive-only texts to future model context.
  private readonly passiveIds = new Set<string>();
  private official = false;
  private gateway?: QQGateway;
  private worker?: Worker;
  private qr?: boolean[][];
  private peers: Peer[] = [];
  private readonly qqFile: string;
  private readonly members: MemberDirectory;
  private readonly personality?:PersonalityUpdates;
  private readonly quotes = new QuoteIndex();
  private readonly pendingImages=new WeakMap<Message,QQImage[]>();
  private readonly profiles: ProfileManager;
  private readonly schedules:ScheduledTasks;
  private readonly drawTokens: DrawTokens;
  private readonly drawings:DrawingQueues;
  private readonly blocked = new Set<string>();
  private readonly store: QQLoginStore;
  private saved = { appId: '', autoConnect: false, warning: '' };
  private qq: z.infer<typeof qqPrefs> = { appId: '', groups: [], friends: [], gateGroups: [] };
  private entries = { live: [] as Entry[], log: [] as Entry[] };
  private counts = { received: 0, replies: 0, sent: 0 };
  version = Date.now();

  constructor(config: Config, file: string, models: ModelRouter, allowSend: boolean, initialUrl: string, privateOnly = false,
      private readonly images?: ImageCache, private readonly perPeer=false, private web?:WebLookup,
      draw?:DrawingProviders, private readonly contexts?: ModelContexts, private readonly webAgent?: WebAgent,
      personalityRuntime?:PersonalityRuntime) {
    if(personalityRuntime)this.personality=new PersonalityUpdates(
      join(dirname(file),'personality-access.local.json'),models,personalityRuntime);
    this.drawings=new DrawingQueues(config.drawing,draw,()=>this.version++);
    this.file = file;
    this.members = new MemberDirectory(join(dirname(file),'qq-members.local.json'),undefined,()=>this.version++);
    this.store = new QQLoginStore(dirname(file));
    this.qqFile = join(dirname(file), 'qq-bot.local.json');
    if (existsSync(this.qqFile)) this.qq = qqPrefs.parse(JSON.parse(readFileSync(this.qqFile, 'utf8')));
    this.config = config;
    const dir=dirname(file);
    const memoryRoot=join(basename(dir)==='config'?dirname(dir):dir,'memory');
    this.drawTokens=new DrawTokens(memoryRoot);
    this.schedules=new ScheduledTasks(join(memoryRoot,'scheduled-tasks.sqlite'),event=>{
      this.version++;
      if(event)this.record('log',event.status==='sent'?'system':'error',
        ['定时任务 #'+event.id,gateLabel(event.groupId),event.status==='sent'?'发送成功':event.status].join(' · '));
    });
    this.profiles = new ProfileManager(memoryRoot,
      config.profileRefresh,models,{
        host:()=>this.live, groups:()=>this.activeGroups(),
        report:text=>this.record('log','system',text), changed:()=>this.version++,
      });
    this.models = models;
    this.meter = new UsageMeter(join(dirname(file), 'token-usage.local.json'),()=>this.version++);
    models.onUsage(event => {
      this.meter.record(event);
      if(event.role==='draw'){
        const label:Record<string,string>={
          DRAW_NO_IMAGE:'未返回成图', DRAW_TOOL_FAILED:'绘图工具未完成', DRAW_REFUSED:'模型拒绝绘图',
          DRAW_TEXT_ONLY:'仅收到文字，未检测到绘图调用', DRAW_INCOMPLETE:'绘图响应未完成',
          DRAW_ACTION_MISMATCH:'绘图操作类型不匹配', DRAW_EMPTY_RESULT:'工具完成但图片为空',
          DRAW_SIZE:'图片压缩失败或超过上传限制', DRAW_UNCHANGED:'返回内容与原图相同',
          DRAW_FORMAT:'返回图片格式无效', TIMEOUT:'绘图超时', BRIDGE_EXIT:'绘图进程退出',
        };
        this.record('log',event.failed?'error':'system',['GPT Image',
          event.failed ? label[event.drawError??''] ?? '未取得成图' : '已生成图片',
          event.drawError,(event.durationMs/1000).toFixed(1)+' 秒'].filter(Boolean).join(' · '));
      }
      if (event.retryCause) {
        const role={personality:'人格更新',mention:'@ 关联抽取',interest:'门控',main:'主回复',web:'WebFetch',vision:'原图识别',detail:'原图补查',memory:'记忆',
          rag:'检索',compact:'门控压缩',mainCompact:'主回复压缩',draw:'普通绘图'}[event.role];
        this.record('log','system',role+' · '+event.retryCause+' · 第 '+((event.attempt??2)-1)+
          ' 次重试'+(event.failed?'失败':'成功'));
      }
      this.version++;
    });
    this.allowSend = allowSend;
    this.privateOnly = privateOnly;
    this.prefs = options.parse(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))
      : { mode: 'forward', url: initialUrl, groups: [], friends: [] });
    this.record('log', 'system', '管理服务已启动，仅监听本机。');
  }

  private get managed() { return this.official && (this.perPeer || !!this.qq.permissions); }

  bridgeStatus(connected: boolean, web?: WebLookup) {
    this.web = web;
    this.syncModes();
    this.record('log', connected && this.models.ready ? 'system' : 'error', !connected
      ? 'Pi 子进程已退出，暂停模型调用并自动重启。'
      : this.models.ready ? 'Pi 子进程已恢复，已重新核对模型和会话权限。'
        : 'Pi 已重新连接，请检查模型配置与登录状态。');
  }

  private dialogues() {
    if(!this.managed || !this.identity || this.phase!=='online')return [];
    const peers:Peer[]=[...[...this.qq.groups,...this.qq.gateGroups].map(id=>({kind:'group' as const,id})),
      ...this.qq.friends.map(id=>({kind:'friend' as const,id}))];
    return peers.map(peer=>{
      const groupId=['qq',this.qq.appId,peer.kind,peer.id].join(':');
      const key=hash(groupId);
      const setting=this.qq.permissions?.[key]??{read:false,reply:false};
      const read=setting.read && !this.blocked.has(groupId) && !(this.privateOnly && peer.kind==='group');
      const reply=read && setting.reply && this.canSend();
      const name=this.groupNames.get(groupId)?.name;
      return {...peer,key,groupId,scope:key.slice(0,12),name,read,reply,requestedReply:setting.reply};
    });
  }

  private activeGroups() {
    return this.dialogues().filter(d=>d.read).map(d=>d.groupId);
  }

  private syncSchedules(){
    const live=this.live;
    if(!live || !this.identity || this.phase!=='online')return this.schedules.bind([]);
    const prefix=(this.official?'qq:':'ob11:')+this.identity.id;
    const config=this.official?this.qq:this.prefs;
    const groups=this.managed ? this.dialogues().filter(d=>d.reply).map(d=>d.groupId) :
      [...config.groups.map(id=>prefix+':group:'+id),
       ...config.friends.map(id=>prefix+(this.official?':friend:':':private:')+id)]
        .filter(group=>!this.blocked.has(group)&&this.allowedReply(group));
    this.schedules.bind(groups,live.runScheduled.bind(live));
  }

  private syncModes() {
    if(!this.managed)return this.syncSchedules();
    const rows=this.dialogues();
    this.sending=rows.some(d=>d.reply);
    this.monitoring=rows.some(d=>d.read&&!d.reply);
    this.profiles.sync();
    this.syncSchedules();
    if(this.monitoring)void this.checkScopes();
    void this.refreshGroupNames();
    this.version++;
  }

  private async refreshGroupNames() {
    const gateway = this.gateway;
    if (!gateway) return;
    for (const {groupId,id,kind,read} of this.dialogues()) {
      if (gateway !== this.gateway) return;
      if (kind !== 'group' || !read || !this.activeGroups().includes(groupId)) continue;
      const cached = this.groupNames.get(groupId);
      if (cached && cached.refreshAt > Date.now()) continue;
      const entry = {name:cached?.name, refreshAt:Infinity};
      this.groupNames.set(groupId,entry);
      const name = await gateway.groupName(id);
      if (gateway !== this.gateway || this.groupNames.get(groupId) !== entry) continue;
      entry.refreshAt = Date.now() + (name ? 30 : 5) * 60000;
      if (name && name !== entry.name) {
        entry.name = name;
        this.version++;
      }
    }
  }

  private resolveProfile(input:unknown) {
    const {group,key}=profileKey.parse(input);
    const row=this.dialogues().find(d=>d.key===group && d.read);
    if(!row)throw new InputError('会话未启用读取。');
    return {id:row.groupId,key};
  }

  profileDetail(input:unknown) {
    const {id,key}=this.resolveProfile(input);
    const result=this.profiles.detail(id,key);
    if(!result)throw new InputError('成员画像不存在。');
    return result;
  }

  snapshot() {
    const { windowMs, maxBatch, maxWaitMs } = this.config;
    const dialogs=this.dialogues();
    const timers=this.schedules.snapshot();
    const observers=this.managed ? dialogs.filter(d=>d.read&&!d.reply) :
      this.qq.gateGroups.map(id=>({id,scope:gateLabel('qq:'+this.qq.appId+':group:'+id)}));
    return { version: this.version, phase: this.phase, detail: this.detail, identity: this.identity, proxy: qqProxy,
      contextWarning: this.contexts?.warning || undefined,
      aggregation: { windowMs, maxBatch, maxWaitMs }, usage: this.meter.snapshot(),
      scheduledTasks:{warning:timers.warning,rows:timers.rows.map(({group,...r})=>({...r,group:gateLabel(group)}))},
      scheduling: this.config.scheduling,personality:this.personality?.snapshot(),
      background:this.live?.delegations.snapshot(gateLabel)??[],
      managed:this.managed, dialogues:dialogs.map(({groupId,...d})=>({...d,
        profiles:d.read?this.profiles.list(groupId):[]})),
      profileRefresh:this.managed?this.profiles.snapshot():undefined,
      config: this.prefs, official: this.official, qq: this.qq, peers: this.peers, qr: this.qr,
      saved: { ...this.saved, exists: this.store.exists },
      modelReady: this.models.ready, sending: this.sending && this.canSend(), allowSend: this.canSend(), privateOnly: this.privateOnly, counts: this.counts,
      gateContextTokens: this.config.gateContextTokens, mainContextTokens:this.config.mainContextTokens,
      mainContexts:Array.from(this.live?.mainHistories??[], ([id,history])=>({label:gateLabel(id),...history.stats()})),
      mentionContextTokens,
      mentionContexts:Array.from(this.live?.mentions?.histories??[],([id,history])=>({label:gateLabel(id),...history.stats()})),
      gateContexts: Array.from(this.live?.gateHistories ?? [], ([id, history]) =>
        ({ label: gateLabel(id), ...history.stats() })),
      monitoring: this.monitoring && this.models.ready, canMonitor: this.canMonitor(),
      observations: observers.map(({id,scope:label}) => {
        return { label, scope: this.scopes.get(id) ?? 'unknown', ...(this.decisions.get(label) ?? { passed: 0, skipped: 0, messages: 0 }) };
      }),
      members:this.members.snapshot(this.official && this.identity ? [
        ...[...this.qq.groups,...this.qq.gateGroups].map(id => 'qq:' + this.qq.appId + ':group:' + id),
        ...this.qq.friends.map(id => 'qq:' + this.qq.appId + ':friend:' + id),
      ] : []),
      images: this.images?.snapshot(), webSearch:this.official ? this.webAgent?.stats ?? this.web?.stats : undefined,
      drawTokens:this.drawTokens.snapshot(), drawings:this.drawings.snapshot(), entries: this.entries };
  }

  async readImage(digest: string) {
    if (!this.images || !this.entries.live.some(e => e.images?.some(view => view.digest === digest))) return;
    return this.images.read(digest).catch(() => undefined);
  }

  private record(channel: keyof Controller['entries'], type: string, text: string, label = '', images?: ImageView[], nested?:Nested, extra?:Pick<Entry,'check'|'search'>) {
    const list = this.entries[channel];
    list.push({ time: Date.now(), type, text: text.slice(0, 1600), label, images, nested, ...extra });
    if (list.length > 50) list.shift();
    this.version++;
  }

  private canSend() {
    if (!this.models.ready) return false;
    if (this.privateOnly) return this.official && !!this.gateway && this.qq.friends.length > 0;
    return this.allowSend;
  }

  private canMonitor() {
    return this.official && !!this.gateway && !this.privateOnly && this.models.ready && this.qq.gateGroups.length > 0;
  }

  private async checkScopes() {
    const gateway = this.gateway;
    if (!gateway) return;
    for (const id of this.qq.gateGroups) {
      if (this.gateway !== gateway || !this.monitoring) return;
      if (this.scopes.has(id)) continue;
      const scope = await gateway.groupScope(id);
      if (this.gateway === gateway && this.qq.gateGroups.includes(id) && !this.scopes.has(id)) {
        this.scopes.set(id, scope);
        this.version++;
      }
    }
  }

  private gateOnly(groupId: string) {
    if(this.managed)return this.dialogues().some(d=>d.groupId===groupId && d.read && !d.reply);
    if (!this.official) return false;
    return this.qq.gateGroups.some(id => groupId === 'qq:' + this.qq.appId + ':group:' + id);
  }

  private allowedReply(groupId: string) {
    if(this.managed)return this.dialogues().some(d=>d.groupId===groupId && d.reply);

    if (!this.sending || !this.canSend() || this.gateOnly(groupId)) return false;
    if (!this.official) return !this.privateOnly;
    const prefix = 'qq:' + this.qq.appId;
    return this.qq.friends.some(id => groupId === prefix + ':friend:' + id) ||
      (!this.privateOnly && this.qq.groups.some(id => groupId === prefix + ':group:' + id));
  }

  private discover(peer: Peer) {
    if (this.peers.some(item => item.id === peer.id && item.kind === peer.kind)) return;
    this.peers.unshift(peer);
    this.peers.length = Math.min(12, this.peers.length);
    this.version++;
  }

  restore(startup = true) {
    if (!this.store.exists) {
      if (startup) return;
      throw new InputError('没有本机登录记录，请重新扫码。');
    }
    this.official = true;
    this.peers = [];
    this.detail = '';
    try {
      const { login, autoConnect } = this.store.load();
      this.saved = { appId: login.appId, autoConnect, warning: '' };
      if (startup && !autoConnect) {
        this.record('log', 'system', '已保存登录，保持手动断开状态。');
        return;
      }
      this.connectOfficial(login, true);
    } catch {
      this.phase = 'error';
      this.detail = '无法解密本机凭据。请使用原系统账户，或重新扫码绑定。';
      this.saved = { appId: '', autoConnect: false, warning: this.detail };
      this.record('log', 'error', this.detail);
    }
  }

  private createHarness(adapter: OutputAdapter, history: MessageStore = new InMemoryMessages(256),
      gateHistories?: Harness['gateHistories'], mainHistories?:Harness['mainHistories']) {
    return new Harness(this.config, {
      messages: history, gateHistories, mainHistories,schedules:this.schedules,
      mentions:new MentionAgent(this.models,this.config,this.contexts?group=>this.contexts!.open(group,'mention'):undefined,
        (group,mode,count)=>{
          this.record('live','note',['@ 关联抽取',gateLabel(group),
            mode==='analyzed'?'相关发言 '+count+' 条':'抽取失败，使用近期原文 '+count+' 条'].join(' · '));
        }),
      openHistory: this.contexts?.open.bind(this.contexts),
      repeatImage: this.official && this.images ? async (message, signal) => {
        if (adapter !== this.gateway || !this.allowedReply(message.groupId)) return;
        const bytes = await this.images!.original(message, message.attachments[0]!.id,
          this.pendingImages.get(message), signal);
        if (bytes) this.pendingImages.delete(message);
        return bytes;
      } : undefined,
      models: this.models,
      onlineSince:()=>this.onlineSince,
      drawings:this.drawings,
      profiles:this.managed ? this.profiles : undefined,
      profileEnabled:group=>this.activeGroups().includes(group),
      profileHint:m=>this.profiles.suggest(m),
      personality:message=>this.personality?.permit(message),
      onProgress:()=>this.version++,
      canReply:group=>(!this.official || adapter===this.gateway) && this.allowedReply(group),
      researchInChat:this.official,
      research:this.webAgent ? (group,task,signal,progress)=>{
        const allowed=()=>!signal.aborted && (!this.official || adapter===this.gateway) && this.allowedReply(group);
        return this.webAgent!.run(group,task,signal,allowed,search=>{
          if (signal.aborted || !allowed()) return;
          const label={found:'已总结 '+search.links.length+' 个网页',partial:'部分页面失败，已总结 '+search.links.length+' 页',
            empty:search.links.length?'未找到相关依据':'未找到来源',failed:'未能核实',blocked:'已拦截',cancelled:'已取消'}[search.status];
          const stage=search.stage && {search:'搜索',fetch:'读取网页',summary:'总结'}[search.stage];
          this.record('live','note',['WebFetch',gateLabel(group),stage,label,search.code].filter(Boolean).join(' · '),
            '',undefined,undefined,{search});
        },progress);
      } : undefined,
      web:this.official && this.web ? async (group,query,signal)=>{
        if (!this.web || !this.allowedReply(group) || adapter !== this.gateway) return {status:'blocked',sources:[]};
        return this.web.run(query,signal,search=>{
          const label={found:search.links.length+' 条结果',empty:'无结果',failed:'查询失败',blocked:'查询内容未通过校验',
            partial:'部分结果',cancelled:'已取消'}[search.status];
          this.record('live','note',['联网搜索',gateLabel(group),label,search.code].filter(Boolean).join(' · '),
            '',undefined,undefined,{search});
        }).catch(err=>{
          if (err instanceof BridgeError) this.models.noteFailure('deepseek',err.code);
          throw err;
        });
      } : undefined,
      inspect:this.official && this.images && this.models.roleReady('detail') ? async(current,plan,signal)=>{
        if(!this.allowedReply(current.groupId))return {status:'unavailable',basis:'会话不允许回复'};
        const title='原图补查 · '+gateLabel(current.groupId)+' · ';
        if (plan.action==='skip') {
          this.record('live','note',title+'门控未请求补查');
          return;
        }
        let via='未调用模型';
        let result:Detail;
        if (plan.action==='inspect') {
          const source={quote:'引用',current:'当前',recent:'近期'}[plan.from];
          const indices=plan.selected.map(s=>s.index).join('、');
          result=await this.images!.detail(current,plan,signal,(method,count)=>{
            via=source+'图 '+indices+' · '+(method==='cache'?'复用结果':'模型核对 '+count+' 张');
          });
        } else {
          const reasons = {
            clarify:{status:'ambiguous',basis:'门控无法确定目标，请指明图片。'},
            missing:{status:'missing',basis:'没有可用的同会话原图，请重新引用或发图。'},
            limit:{status:'unavailable',basis:'一次最多补查 '+maxImageBatch+' 张原图，请指定范围。'},
            invalid:{status:'unavailable',basis:'门控返回的图片选择无效，未提交原图。'},
          } as const;
          result=reasons[plan.action];
        }
        signal.throwIfAborted();
        const label={album:'组图',ambiguous:'需要澄清',missing:'未定位原图',unknown:'依据不足',
          unavailable:'不可用',observed:'可见证据',candidate:'候选'}[result.status];
        const clean = <T extends Finding>(item:T)=>({
          ...item,label:item.label && safeText(item.label),basis:safeText(item.basis),
        });
        const view=result.status==='album' ? {...result,items:result.items.map(clean)} : clean(result);
        this.record('live','note',title+via+' · '+label,'',undefined,undefined,{check:view});
        return result;
      } : undefined,
      gateOnly: groupId => this.gateOnly(groupId) ? gateLabel(groupId) : undefined,
      canDraw:groupId=>(!this.official || this.gateway===adapter) && this.allowedReply(groupId),
      onDecision: ({ reply, reason, count, gateGroup }) => {
        if (gateGroup) {
          const stats = this.decisions.get(gateGroup) ?? { passed: 0, skipped: 0, messages: 0 };
          stats[reply ? 'passed' : 'skipped']++;
          stats.messages += count;
          this.decisions.set(gateGroup, stats);
          this.record('live', 'note', ['仅门控 ' + gateGroup, count + ' 条', reply ? '通过，未回复' : '跳过', reason]
            .filter(Boolean).join(' · '));
          return;
        }
        const action = reply ? '兴趣门控通过' : '兴趣门控跳过了这批消息';
        this.record('live', 'note', [action, count + ' 条', reason].filter(Boolean).join(' · '));
      },
      onSkip: (group,reason,count) => {
        const label={QUEUE_FULL:'队列已满',STALE_BATCH:'等待超时',BATCH_LIMIT:'合并后超过批次上限'}[reason];
        this.record('log','note',gateLabel(group)+' · '+label+'，跳过 '+count+' 条消息的回复任务。');
      },
      onTask: task => {
        if (task.kind === 'batch' && task.state === 'queued') {
          this.record('log', 'system', '普通群消息已入队，本批 ' + task.sourceIds.length + ' 条。');
        }
        if (task.state === 'failed') {
          if (!this.models.ready && !this.models.recovering) {
            this.sending = this.monitoring = false;
            this.schedules.bind([]);
            void this.live?.stop();
          }
          const explanations:Record<string,string> = {
            INSUFFICIENT_BALANCE:'模型余额不足，已暂停自动回复。',
            INVALID_MAIN_JSON:'主回复返回的 JSON 无法解析，未调用发送接口。',
            INVALID_MAIN_SCHEMA:'主回复的字段未通过校验，未调用发送接口。',
            INVALID_MODEL_OUTPUT:'门控输出未通过校验，已停止本轮处理。',
          };
          const failure = explanations[task.error ?? ''] ??
            (task.error?.startsWith('QQ_SEND') ? 'QQ 未确认发送' : '任务失败');
          this.record('live', 'error', [gateLabel(task.groupId),failure,task.error].join(' · '));
        }
      },
      output: { send: async (reply, signal) => {
        if (signal.aborted || !this.allowedReply(reply.groupId) || (this.official && adapter !== this.gateway)) {
          throw new BridgeError('QQ_DENIED','Reply no longer permitted.');
        }
        this.counts.replies++;
        this.version++;
        const receipt = await adapter.send(reply, signal);
        if (receipt?.reference && adapter === this.gateway && !signal.aborted) {
          const image=reply.segments.find(seg=>seg.type==='image');
          const digest=image && this.images
            ? await this.images.rememberDrawing(image.data).catch(()=>undefined) : undefined;
          if(!signal.aborted && adapter===this.gateway && this.allowedReply(reply.groupId))
            this.quotes.remember(reply.groupId,receipt.reference,receipt.id,reply.replyToId,digest);
        }
        this.counts.sent++;
        const text = reply.segments.map(seg => seg.type === 'text' ? seg.text : '〔附件〕').join(' ');
        const action = reply.repeat ? '自动复读' : '已发送';
        this.record('live', 'bot', text, this.managed ? action+' · '+gateLabel(reply.groupId) : action);
        return receipt;
      } },
    });
  }

  async action(name: string, body: unknown) {
    if(this.managed && ['send-mode','gate-mode','qq-access'].includes(name)) {
      throw new InputError('请刷新页面，在每个会话中分别设置读取与回复。');
    }
    switch (name) {
      case 'personality-grant': {
        if(!this.personality || !this.identity || this.phase!=='online')throw new InputError('请先连接机器人。');
        const bot=(this.official?'qq:':'ob11:')+this.identity.id;
        const input=z.union([
          z.strictObject({bot:z.string(),group:digest,id:z.string().regex(/^#[a-zA-Z0-9_-]{12}$/)}),
          z.strictObject({bot:z.string(),userId:z.string().trim().regex(/^[a-zA-Z0-9_-]{1,80}$/)}),
        ]).parse(body);
        if(input.bot!==bot)throw new InputError('账号已切换，请刷新页面。');
        if('group' in input){
          const d=this.official && this.dialogues().find(row=>row.key===input.group && row.read);
          const key=d && this.members.resolve(d.groupId,input.id);
          if(!d || !key)throw new InputError('未找到该会话中的发言者。');
          this.personality.grant(d.groupId,key);
        }else{
          if(!this.official && !account.safeParse(input.userId).success)throw new InputError('请输入有效的 QQ 号。');
          const source=bot+':account';
          this.personality.grant(source,memberKey(source,input.userId));
        }
        this.record('log','system','已在本机授权账号更新机器人全局人设。');
        return;
      }
      case 'personality-revoke': {
        if(!this.personality)throw new InputError('当前服务未配置人格更新。');
        const {grant}=z.strictObject({grant:z.uuid()}).parse(body);
        this.personality.revoke(grant);
        this.record('log','system','已撤销人格更新授权。');
        return;
      }
      case 'comfy-release': {
        const {mode}=z.strictObject({mode:z.enum(['vram','all'])}).parse(body);
        if(!this.drawings.releaseMemory(mode))throw new InputError('请确认 ComfyUI 已配置，且指定模型队列空闲。');
        return;
      }
      case 'draw-token-add': {
        const {token}=z.strictObject({token:z.string().trim()}).parse(body);
        if (!this.drawTokens.add(token)) throw new InputError('该 Token 已录入或已停用。');
        this.version++;
        return;
      }
      case 'draw-token-revoke': {
        const {id}=z.strictObject({id:z.int().positive()}).parse(body);
        if (!this.drawTokens.revoke(id)) throw new InputError('该 Token 不存在或已停用。');
        this.version++;
        return;
      }
      case 'qq-mode': {
        if(!this.managed||!this.gateway||!this.identity||this.phase!=='online')throw new InputError('请先上线官方机器人。');
        const input=peerKey.extend(modeSchema.shape).parse(body);
        if(input.appId!==this.identity.id)throw new InputError('机器人账号已切换。');
        const {kind,id,read,reply}=input;
        const groupId=['qq',input.appId,kind,id].join(':');
        const key=hash(groupId);
        const old=this.dialogues().find(d=>d.groupId===groupId);
        if(!old && !this.peers.some(p=>p.kind===kind&&p.id===id))throw new InputError('未知会话。');
        if(read && this.privateOnly && kind==='group')throw new InputError('当前仅授权私聊。');
        if(read && reply && !this.canSend())throw new InputError('当前进程未授权发送或模型未就绪。');
        const next=structuredClone(this.qq);
        if(kind==='group'){
          next.groups=next.groups.filter(i=>i!==id);
          next.gateGroups=next.gateGroups.filter(i=>i!==id);
          (reply ? next.groups : next.gateGroups).push(id);
        }else if(!next.friends.includes(id))next.friends.push(id);
        next.permissions={...next.permissions,[key]:{read,reply}};
        const checked=qqPrefs.parse(next);
        atomicText(this.qqFile,JSON.stringify(checked,null,2)+'\n');
        this.qq=checked;
        this.blocked.delete(groupId);
        this.peers=this.peers.filter(p=>p.id!==id||p.kind!==kind);
        if(old && (old.reply!==reply||!read))this.live?.cancelGroups(group=>group===groupId);
        if(!read){
          this.schedules.forget(groupId);
          this.contexts?.forget(groupId);
          this.live?.gateHistories.delete(groupId);
          this.live?.mainHistories.delete(groupId);
          this.live?.mentions?.histories.delete(groupId);
          this.live?.messages.forget?.(groupId);
          this.quotes.forget(groupId);
        }
        this.syncModes();
        this.record('log','system','会话 '+gateLabel(groupId)+' · '+(read?(reply?'允许读取与回复':'只读，允许画像更新'):'已停止读取'));
        return;
      }
      case 'profile-refresh': {
        const {id,key}=this.resolveProfile(body);
        if(!this.models.ready || !this.models.roleReady('memory'))throw new InputError('画像模型未就绪。');
        if(!this.profiles.manual(id,key))throw new InputError('已是最新，没有待消费的发言。');
        this.record('log','system','已申请单人画像刷新。');
        return;
      }
      case 'profile-edit':
      case 'profile-delete': {
        const {group,key,revision,ref,text}=profileKey.extend({
          revision:z.int().nonnegative(),ref:z.string().regex(/^C\d+$/).optional(),text:z.string().trim().min(1).max(80).optional(),
        }).parse(body);
        const {id}=this.resolveProfile({group,key});
        if((name==='profile-edit')!==!!ref || !this.profiles.edit(id,key,revision,ref,text))throw new InputError('版本已变化，请重新读取。');
        this.record('log','system',ref?'已修订画像条目。':'已删除该会话内的成员画像和增量。');
        return;
      }
      case 'qq-resume':
        if (!['idle', 'error'].includes(this.phase)) throw new InputError('请先断开当前连接。');
        return this.restore(false);
      case 'qq-forget':
        if (!this.official && !['idle', 'error'].includes(this.phase)) throw new InputError('请先断开 OneBot。');
        for (const id of [...this.qq.groups,...this.qq.gateGroups]) this.contexts?.forget('qq:'+this.qq.appId+':group:'+id);
        for (const id of this.qq.friends) this.contexts?.forget('qq:'+this.qq.appId+':friend:'+id);
        for (const id of [...this.qq.groups,...this.qq.gateGroups])this.schedules.forget('qq:'+this.qq.appId+':group:'+id);
        for (const id of this.qq.friends)this.schedules.forget('qq:'+this.qq.appId+':friend:'+id);
        this.store.forget();
        this.saved = { appId: '', autoConnect: false, warning: '' };
        await this.disconnect();
        this.record('log', 'system', '已清除本机 QQ 登录凭据，保留白名单。');
        return;
      case 'qq-bind':
      case 'qq-connect': {
        if (!['idle', 'error'].includes(this.phase)) throw new InputError('请先断开当前连接。');
        const login = name === 'qq-connect' ? credentialsSchema.parse(body) : undefined;
        this.official = true;
        this.detail = '';
        this.peers = [];
        if (login) this.connectOfficial(login);
        else this.pair();
        return;
      }
      case 'qq-access': {
        if (!this.gateway || this.phase !== 'online') throw new InputError('请先连接 QQ 官方机器人。');
        const access = accessSchema.safeParse(body);
        if (!access.success) throw new InputError('请检查 OpenID 格式，回复群和仅门控群不能重复。');
        if (this.qq.gateGroups.length && !Object.hasOwn(body as object, 'gateGroups')) {
          throw new InputError('页面版本已过期，请刷新。仅门控群已保留。');
        }
        if (access.data.groups.some(id => this.qq.gateGroups.includes(id))) {
          throw new InputError('禁止直接把仅门控群改为自动回复。请先单独移出名单并保存。');
        }
        const next = { appId: this.qq.appId, ...access.data };
        writeFileSync(this.qqFile + '.tmp', JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
        renameSync(this.qqFile + '.tmp', this.qqFile);
        for(const group of this.qq.groups)if(!next.groups.includes(group))this.schedules.forget('qq:'+this.qq.appId+':group:'+group);
        for(const user of this.qq.friends)if(!next.friends.includes(user))this.schedules.forget('qq:'+this.qq.appId+':friend:'+user);
        this.qq = next;
        this.sending = this.monitoring = false;
        const previous = this.live;
        this.live = this.createHarness(this.gateway);
        this.syncSchedules();
        await previous?.stop();
        this.record('log', 'system', '官方机器人白名单已更新，当前仅接收。');
        return;
      }
      case 'save':
      case 'connect': {
        if (this.phase !== 'idle' && this.phase !== 'error') throw new InputError('请先断开当前连接。');
        const input = connection.safeParse(body);
        if (!input.success) throw new InputError('请检查本机 WebSocket 地址、端口和白名单中的数字 ID。');
        const { token, ...config } = input.data;
        if (name === 'connect' && config.mode === 'reverse' && !token) {
          throw new InputError('反向连接需要填写与协议端一致的访问令牌。');
        }
        this.official = false;
        writeFileSync(this.file + '.tmp', JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
        renameSync(this.file + '.tmp', this.file);
        this.prefs = config;
        this.record('log', 'system', '接入配置已保存，令牌未写入文件。');
        if (name === 'save') { this.phase = 'idle'; this.detail = ''; return; }
        this.onebot = { token, attempt: 0, sending: false };
        this.connectOneBot();
        return;
      }
      case 'disconnect':
        if (this.official && this.saved.autoConnect) {
          try {
            this.store.setAutoConnect(false);
            this.saved.autoConnect = false;
          } catch {
            this.saved.warning = '无法保存暂停状态，重启服务可能再次连接。';
            this.record('log', 'error', this.saved.warning);
          }
        }
        return this.disconnect();
      case 'network': {
        if (this.gateway || this.worker || this.phase === 'retrying') throw new InputError('请断开 QQ 连接后再修改网络。');
        const { proxy } = z.strictObject({ proxy: z.string().max(512) }).parse(body);
        try { saveProxy(proxy); }
        catch { throw new InputError('请填写有效的 HTTP(S) 代理地址，不含密码、路径或查询参数。'); }
        this.record('log', 'system', qqProxy === 'direct' ? 'QQ 已切换到直连。' : 'QQ 已切换到指定代理。');
        return;
      }
      case 'probe': {
        try {
          const status = await probeQQ();
          this.record('log', 'system', '腾讯网关可达，HTTP ' + status + '（未携带账号凭据）。');
        } catch { throw new InputError('无法访问腾讯网关，请检查 QQ 专用网络配置。'); }
        return;
      }
      case 'gate-mode': {
        const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(body);
        if (enabled && (!this.canMonitor() || this.phase !== 'online')) {
          throw new InputError('需要已上线的官方机器人、已配置的模型和仅门控群。');
        }
        this.monitoring = enabled;
        if (enabled) void this.checkScopes();
        else this.live?.cancelGroups(id => this.gateOnly(id));
        this.record('log', 'system', enabled ? '已开启仅门控群测试，不生成或发送回复。' : '已暂停仅门控群测试。');
        return;
      }
      case 'send-mode': {
        const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(body);
        const access = this.official ? this.qq : this.prefs;
        if (enabled && (!this.canSend() || this.phase !== 'online' ||
          !access.groups.length && !access.friends.length)) throw new InputError('需要授权发送、在线账号和白名单。');
        this.sending = enabled;
        this.syncSchedules();
        if (!enabled) this.live?.cancelGroups(id => !this.gateOnly(id));
        this.record('log', 'system', enabled ? (this.privateOnly ? '仅开启官方机器人白名单私聊回复。' : '已开启自动回复。') : '已停止自动回复。');
        return;
      }
      case 'clear': {
        const { channel } = z.strictObject({ channel: z.enum(['live', 'log']) }).parse(body);
        this.entries[channel] = [];
        this.version++;
        return;
      }
      default: throw new InputError('未知操作。');
    }
  }

  private pair() {
    const worker = this.worker = new Worker(new URL('../plugin/qq/bind.js', import.meta.url), {
      env: {}, execArgv: [],
    });
    this.phase = 'pairing';
    this.record('log', 'system', '正在向腾讯申请扫码绑定。');
    const fail = () => {
      if (this.worker === worker) void this.disconnect('扫码授权未完成，请重试或使用 AppID 和 AppSecret。');
    };
    this.timer = setTimeout(fail, 180000);
    worker.on('error', fail);
    worker.on('exit', fail);
    worker.on('message', frame => {
      if (this.worker !== worker) return;
      if (frame.qr || frame.expired) {
        this.qr = frame.qr;
        this.version++;
        return;
      }
      const result = credentialsSchema.safeParse(frame.credentials);
      if (!result.success) return fail();
      this.worker = this.qr = undefined;
      clearTimeout(this.timer);
      void worker.terminate();
      this.connectOfficial(result.data);
    });
  }

  private connectOfficial(login: Credentials, fromStore = false, attempt = 0, resumeSending = false,
      history: MessageStore = new InMemoryMessages(256), resumeMonitoring = false, gateHistories?: Harness['gateHistories'],
      mainHistories?:Harness['mainHistories'], session: QQSession = {}) {
    this.phase = 'checking';
    this.detail = '';
    this.record('log', 'system', '正在验证 QQ 机器人并连接腾讯网关。');
    let onlineAt = 0;
    let hasSavedLogin = fromStore;
    const gateway = new QQGateway(login, {
      online: name => {
        if (this.gateway !== gateway) return;
        onlineAt = Date.now();
        this.onlineSince=onlineAt;
        try {
          if (!fromStore) this.store.save(login);
          else if (!this.saved.autoConnect) this.store.setAutoConnect(true);
          hasSavedLogin = true;
          this.saved = { appId: login.appId, autoConnect: true, warning: '' };
          this.record('log', 'system', fromStore ? '已恢复 QQ 官方机器人登录。' : 'QQ 登录凭据已加密保存在本机。');
        } catch {
          this.saved.warning = '当前连接有效，但无法保存本次登录，请检查系统凭据保护及文件权限。';
          this.record('log', 'error', this.saved.warning);
        }
        if (this.qq.appId !== login.appId) this.qq = { appId: login.appId, groups: [], friends: [], gateGroups: [] };
        this.identity = { name, id: login.appId };
        this.phase = 'online';
        this.live = this.createHarness(gateway, history, gateHistories, mainHistories);
        this.monitoring = resumeMonitoring && !!this.qq.gateGroups.length;
        if (this.monitoring) void this.checkScopes();
        this.sending = resumeSending && !!(this.qq.groups.length || this.qq.friends.length);
        this.syncModes();
        this.record('log', 'system', '腾讯网关已就绪。只有白名单消息会进入模型。');
      },
      allowReply: groupId => this.gateway === gateway && this.allowedReply(groupId),
      interruptRepeat: groupId => {
        if (this.gateway === gateway) this.live?.repeater.interrupt(groupId);
      },
      scopeChanged: (id, scope) => {
        if (this.gateway !== gateway || !this.qq.gateGroups.includes(id)) return;
        this.scopes.set(id, scope);
        this.record('log', 'system', '仅门控群接收范围已更新 · ' + scope);
      },
      membership: (id, joined) => {
        if (this.gateway !== gateway) return;
        const groupId = 'qq:' + login.appId + ':group:' + id;
        this.scopes.delete(id);
        if (!joined) {
          this.schedules.forget(groupId);
          this.contexts?.forget(groupId);
          this.groupNames.delete(groupId);
          this.quotes.forget(groupId);
          this.blocked.add(groupId);
          this.syncModes();
          this.live?.cancelGroups(group => group === groupId);
          this.live?.gateHistories.delete(groupId);
          this.live?.mainHistories.delete(groupId);
          this.live?.mentions?.histories.delete(groupId);
          this.peers = this.peers.filter(p => p.kind !== 'group' || p.id !== id);
        } else if (!this.qq.groups.includes(id) && !this.qq.gateGroups.includes(id)) {
          this.discover({ kind: 'group', id });
        }
        this.record('log', 'system', '腾讯已确认机器人' + (joined ? '加入群聊' : '退出群聊') + ' · ' + gateLabel(groupId));
      },
      receive: (peer, message, images, sender) => {
        if (this.gateway !== gateway || message.groupId !== ['qq', login.appId, peer.kind, peer.id].join(':')) return;
        const allowed = peer.kind === 'group' ? this.qq.groups.includes(peer.id) || this.qq.gateGroups.includes(peer.id)
          : this.qq.friends.includes(peer.id);
        if (!allowed) return this.discover(peer);
        if (this.managed && !this.activeGroups().includes(message.groupId))return;
        if (this.managed && peer.kind === 'group' &&
            (this.groupNames.get(message.groupId)?.refreshAt ?? 0) <= Date.now()) void this.refreshGroupNames();
        this.ingest(message, images, sender);
      },
      failed: (reason, retryable, minimumDelay = 0) => {
        if (this.gateway !== gateway) return;
        const delayIndex = onlineAt && Date.now() - onlineAt >= 60000 ? 0 : attempt;
        // Preserve the user-confirmed mode only on an automatic retry of this same session.
        const keepSending = onlineAt ? this.sending : resumeSending;
        const keepMonitoring = onlineAt ? this.monitoring : resumeMonitoring;
        // Saving the allowlist replaces the harness. Its current store owns the latest message IDs.
        const currentHistory = this.live?.messages ?? history;
        const currentGates = this.live?.gateHistories ?? gateHistories;
        const currentMain = this.live?.mainHistories ?? mainHistories;
        void this.disconnect(reason);
        if (!retryable) return;
        this.retryConnection(reason, delayIndex, () => this.connectOfficial(login, hasSavedLogin,
          delayIndex + 1, keepSending, currentHistory, keepMonitoring, currentGates, currentMain, session), minimumDelay);
      },
    });
    this.gateway = gateway;
    void gateway.start(session);
  }

  private retryConnection(reason: string, attempt: number, connect: () => void, minimumDelay = 0) {
    const delay = Math.max(minimumDelay, retryDelay(attempt));
    this.phase = 'retrying';
    this.detail = reason + ' ' + Math.ceil(delay / 1000) + ' 秒后尝试第 ' + (attempt + 1) + ' 次重连。';
    this.record('log', 'system', this.detail);
    this.timer = setTimeout(() => {
      if (this.phase === 'retrying') connect();
    }, delay);
  }

  private connectOneBot() {
    if (!this.onebot) return;
    this.detail = '';
    if (this.prefs.mode === 'reverse') {
      this.phase = 'waiting';
      this.record('log', 'system', '正在等待 OneBot 11 反向连接。');
      return;
    }
    this.phase = 'connecting';
    this.record('log', 'system', '正在连接本机协议端。');
    const { token } = this.onebot;
    const { url } = this.prefs;
    this.attach(new WebSocket(url, { agent: qqAgent(url), handshakeTimeout: 6000, maxPayload: 131072,
      perMessageDeflate: false, headers: token ? { Authorization: 'Bearer ' + token } : {} }));
  }

  accepts(auth: string | undefined) {
    return this.phase === 'waiting' && !this.socket && !!this.onebot?.token && auth === 'Bearer ' + this.onebot.token;
  }

  attach(socket: WebSocket) {
    const session = this.onebot;
    if (!session || this.socket) return socket.terminate();
    this.socket = socket;
    const fail = (message: string, retryable = true) => {
      if (this.socket !== socket) return;
      if (this.live && this.identity) {
        session.user = this.identity.id;
        session.sending = this.sending;
        const { messages, gateHistories, mainHistories } = this.live;
        session.history = { messages, gateHistories, mainHistories };
        if (Date.now() - this.onlineSince >= 60000) session.attempt = 0;
      }
      void this.disconnect(message);
      if (!retryable) return;
      this.onebot = session;
      if (this.prefs.mode === 'reverse') {
        this.phase = 'waiting';
        this.detail = message + ' 等待协议端重新连接。';
        this.record('log','system',this.detail);
      } else {
        this.retryConnection(message, session.attempt++, () => this.connectOneBot());
      }
    };
    socket.once('unexpected-response', (_, response) => {
      response.resume();
      const denied = response.statusCode === 401 || response.statusCode === 403;
      fail(denied ? '协议端拒绝访问，请检查令牌。' : '协议端握手失败。', !denied);
    });
    socket.on('error', () => fail('连接失败，请检查协议端是否启动、地址和令牌是否正确。'));
    socket.once('close', () => fail('协议端已断开，请检查后重新连接。'));
    const probe = () => {
      if (this.socket !== socket) return;
      this.phase = 'checking';
      this.version++;
      this.timer = setTimeout(() => fail('账号检查超时，请使用支持 API 调用的通用 WebSocket 端点。'), 6000);
      let identity: Identity | undefined;
      let online = false;
      const read = (raw: WebSocket.RawData) => {
        if (this.socket !== socket) return;
        let frame;
        try { frame = JSON.parse(raw.toString()); } catch { return; }
        if (frame?.echo !== 'get_login_info' && frame?.echo !== 'get_status') return;
        if (frame?.status !== 'ok' || frame.retcode !== 0) return fail('协议端拒绝账号检查，请确认已登录。', false);
        if (frame.echo === 'get_status') {
          if (frame.data?.online !== true) return fail('协议端报告账号未上线，请先在协议端登录。');
          online = true;
        } else {
          const result = account.safeParse(String(frame.data?.user_id));
          if (!result.success) return fail('协议端没有返回有效的账号。', false);
          identity = { id: result.data, name: String(frame.data?.nickname ?? '').slice(0, 48) };
        }
        if (!online || !identity) return;
        if (session.user && session.user !== identity.id) return fail('协议端账号已变更，请手动确认后重新连接。', false);
        clearTimeout(this.timer);
        socket.off('message', read);
        this.identity = identity;
        this.onlineSince=Date.now();
        this.phase = 'online';
        this.detail = '';
        this.sending = session.sending;
        this.record('log', 'system', this.sending ? '已核对原账号，恢复已授权的回复。' : '已确认账号在线，当前仅接收。');
        const adapter = OneBot.attach({ ...this.prefs, selfId: identity.id }, socket,
          m => { if (this.socket === socket) this.ingest(m); }, () => fail('协议端报告账号已离线。'));
        const history = session.history;
        this.live = this.createHarness(adapter, history?.messages, history?.gateHistories, history?.mainHistories);
        this.syncSchedules();
      };
      socket.on('message', read);
      for (const action of ['get_login_info', 'get_status']) socket.send(JSON.stringify({ action, echo: action, params: {} }));
    };
    if (socket.readyState === WebSocket.OPEN) probe();
    else socket.once('open', probe);
  }

  private drawAccess(host:Harness,message:Message,sources?:QQImage[],sender?:QQSender,
      digest?:string,named=false):DrawAccess {
    const access:DrawAccess={...this.drawTokens.forUser(message,()=>this.version++),reference:sender?.replyIndex};
    if(!this.official){
      if(!named && (message.replyToId || message.attachments.some(isImage)))access.referenceKind='missing';
      return access;
    }
    const quoted=message.attachments.filter(a=>(named || message.replyToId || message.unresolvedQuote) && a.quoted && isImage(a) &&
      (!a.path || a.path==='1' || ((message.replyToId || message.unresolvedQuote) && a.path.startsWith('1.'))));
    const attached=named?[]:message.attachments.filter(a=>isImage(a) && !a.quoted && !a.path);
    if(!message.replyToId && !message.unresolvedQuote && !quoted.length && !attached.length)return access;
    const parent=message.replyToId?host.messages.get(message.groupId,message.replyToId):undefined;
    const originals=parent?.attachments.filter(a=>!a.quoted && !a.path && isImage(a))??[];
    if(!named && (attached.length+Math.max(quoted.length,originals.length,digest?1:0)>1)){
      access.referenceKind='multiple';
      return access;
    }
    const asset=originals[0],inline=attached[0]??quoted[0];
    if(!named && parent && !asset && !inline && !digest)return access;
    access.referenceKind=attached.length?'current':digest || asset || inline?'quote':'missing';
    const allowed=()=>host===this.live && this.allowedReply(message.groupId) && (!named || access.registered());
    access.loadReference=async signal=>{
      if(!this.images || !allowed())return;
      signal.throwIfAborted();
      // Prefer the confirmed original over an embedded QQ preview. Never
      // substitute another message, the quoted bot's trigger, or a recent photo.
      let bytes:Buffer|undefined;
      if(digest)bytes=(await this.images.read(digest).catch(()=>undefined))?.bytes;
      else if(parent && asset)bytes=await this.images.original(parent,asset.id,this.pendingImages.get(parent),signal)
        .catch(()=>undefined);
      if(!bytes && inline){
        const current=host.messages.get(message.groupId,message.id)??message;
        bytes=await this.images.original(current,inline.id,sources,signal);
      }
      signal.throwIfAborted();
      if(bytes && allowed()){
        this.record('live','note',named?'SnapRef · '+gateLabel(message.groupId)+' · 已读取引用图，仅用于底图':
          'GPT Image · '+gateLabel(message.groupId)+' · 已读取改图原图');
        return bytes;
      }
    };
    return access;
  }

  private ingest(message: Message, sources?: QQImage[], sender?: QQSender) {
    const host = this.live;
    if (!host || message.isSelf) return;
    try {
      const observing = this.gateOnly(message.groupId);
      const active = this.managed ? this.models.ready && this.activeGroups().includes(message.groupId) :
        observing ? this.monitoring && this.canMonitor() : this.allowedReply(message.groupId);
      const key = JSON.stringify([message.groupId, message.id]);
      if (this.passiveIds.has(key) || host.messages.get(message.groupId,message.id)) return;
      const command=parseCommand(message);
      if (command) {
        host.repeater.interrupt(message.groupId);
        // Remember received IDs across automatic reconnects without keeping the
        // command body, even when it was received in a read-only conversation.
        this.passiveIds.add(key);
        if (this.passiveIds.size>2048) this.passiveIds.delete(this.passiveIds.values().next().value!);
        this.counts.received++;
        const title='超级门控 · '+gateLabel(message.groupId)+' · /'+command.name;
        if (!this.allowedReply(message.groupId)) return this.record('live','note',title+' · 未授权回复，已跳过');
        if(command.name==='update'){
          if(!this.personality?.permit(message))return this.record('live','note',title+' · 未授权或重复更新，已跳过');
          if(sender?.refs?.parent || sender?.ambiguousTarget || sender?.targets?.length)
            return this.record('live','note',title+' · 含引用或其他提及，已跳过');
        }
        // Resolve the command's parent without indexing its own prompt or token.
        const digest=command.name==='draw' && this.official?this.quotes.route(message,{parent:sender?.refs?.parent}):undefined;
        const access=command.name==='draw'
          ? this.drawAccess(host,message,sources,sender,digest,command.argument.startsWith('#')) : undefined;
        const result=host.receive(message,undefined,access);
        this.record('live','note',title+(result.status==='queued'?' · 已分派':' · 已跳过'));
        return;
      }
      redactPrivateCommands(message);
      const member = this.official
        ? this.members.observe(message.groupId,message.userId,message.timestamp ?? Date.now(),sender) : undefined;
      if (member?.name) message.senderName = member.name;
      if(this.managed && this.profiles.accept(message,sender)) {
        host.repeater.interrupt(message.groupId);
        this.passiveIds.add(key);
        if(this.passiveIds.size>2048)this.passiveIds.delete(this.passiveIds.values().next().value!);
        this.counts.received++;this.version++;return;
      }
      const digest=active && this.official?this.quotes.route(message,sender?.refs):undefined;
      const views: ImageView[] = [];
      if (active) {
        const cache = this.images;
        const prepare = this.official && cache && sources?.length
          ? (m: Message, signal: AbortSignal) => cache.enrich(m, sources, signal,
            observing ? gateLabel(m.groupId) : undefined, view => {
              if (host !== this.live || signal.aborted) return;
              views.push(view);
              this.version++;
            }).finally(()=>this.pendingImages.delete(m)) : undefined;
        const access=this.official && this.allowedReply(message.groupId) && this.drawings.regularAvailable
          ? this.drawAccess(host,message,sources,sender,digest) : undefined;
        const result = host.receive(message, prepare,access);
        if (result.status === 'duplicate') return;
        // Commands can run ahead of the aggregation window and image analysis.
        const stored=prepare && result.status !== 'overloaded' && host.messages.get(message.groupId,message.id);
        if(stored && sources)this.pendingImages.set(stored,sources);
      } else {
        host.repeater.interrupt(message.groupId);
        this.passiveIds.add(key);
        if (this.passiveIds.size > 2048) this.passiveIds.delete(this.passiveIds.values().next().value!);
      }
      this.counts.received++;
      const label = message.explicit ? '好友 ' + message.userId : '群 ' + message.groupId.split(':').at(-1) + ' · ' + message.userId;
      const channel = message.explicit ? '私聊' : observing ? '仅门控' : '群聊';
      const senderLabel = member ? [channel,gateLabel(message.groupId),member.name,member.id].filter(Boolean).join(' · ') : label;
      this.record('live', 'user', message.text || '〔附件〕', senderLabel,
        active && this.images && sources?.length ? views : undefined, message.embedded?.length ? {
          rows:message.embedded, clipped:!!message.clipped,
          attachments:message.attachments.flatMap(a => a.path ? [{path:a.path,kind:a.kind}] : []),
        } : undefined);
    } catch { this.record('log', 'error', '跳过无效事件。'); }
  }

  async shutdown() {
    // Do not run the user-facing disconnect action, which disables auto-login.
    await this.disconnect();
    await this.drawings.idle();
    await this.schedules.close();
    await this.meter.flush();
  }

  async disconnect(reason = '') {
    this.schedules.bind([]);
    clearTimeout(this.timer);
    const worker = this.worker;
    this.worker = this.qr = undefined;
    if (worker) void worker.terminate();
    this.profiles.stop();
    this.drawTokens.close();
    if(!reason)this.quotes.forget();
    this.gateway?.close();
    this.gateway = undefined;
    this.groupNames.clear();
    this.scopes.clear();
    this.peers = [];
    const socket = this.socket;
    const host = this.live;
    this.socket = this.live = this.identity = undefined;
    this.onebot = undefined;
    this.phase = reason ? 'error' : 'idle';
    this.detail = reason;
    this.sending = this.monitoring = false;
    socket?.terminate();
    this.record('log', reason ? 'error' : 'system', reason || '已停止连接。');
    await host?.stop();
    await Promise.all([this.contexts?.flush(), this.members.flush(), this.meter.flush()]);
  }
}
