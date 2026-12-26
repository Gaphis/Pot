import type { SenderInfo as QQSender } from '../../shared/channel.js';
import https from 'node:https';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { shareTarget } from '../../shared/urls.js';
import { references } from './references.js';
import { safeText, transcript } from './transcript.js';
import { normalizeFaces } from './faces.js';
import { imageUrl,type QQImage } from './images.js';
import { attachmentName,inputFormat,inputBytes,validDocument,type DocumentSource } from '../../shared/documents.js';
import { SingleFlight } from '../../network/single-flight.js';
import { qqAgent } from '../../network/qq.js';
import { BridgeError, ImageUploadRejected } from '../../shared/errors.js';
import { compatibleImage } from './upload-image.js';
import { qqVoice } from './voice.js';
import { imageType, qqImageLimit } from '../../shared/media.js';
import type { EmbeddedMessage, Message, OutputAdapter, Reply } from '../../shared/channel.js';

const openid = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const list = z.array(openid).max(64).transform(values => [...new Set(values)]);
export const accessSchema = z.strictObject({ groups: list, friends: list, gateGroups: list.default([]) })
  .refine(access => !access.groups.some(id => access.gateGroups.includes(id)), 'Group modes must be disjoint.');
export const credentialsSchema = z.strictObject({
  appId: z.string().trim().regex(/^[0-9]{1,24}$/),
  appSecret: z.string().trim().min(1).max(256),
});
export type Access = z.infer<typeof accessSchema>;
export type Credentials = z.infer<typeof credentialsSchema>;
// Only shared by automatic reconnects of one authenticated account. Never persisted.
export interface QQSession {
  appId?: string;
  id?: string;
  seq?: number;
  name?: string;
  refreshed?: boolean;
}
const receiveScope = z.enum(['all', 'only_mention', 'mention_and_context']);
export type ReceiveScope = z.infer<typeof receiveScope> | 'restricted' | 'unknown';
export type Peer = { kind: 'group' | 'friend'; id: string };
export type { SenderInfo as QQSender } from '../../shared/channel.js';
export type Hooks = {
  online: (name: string) => void;
  receive: (peer: Peer, message: Message, images?: QQImage[], sender?: QQSender) => void;
  voice?: (message: Message) => void;
  interruptRepeat?: (groupId: string) => void;
  allowReply: (groupId: string) => boolean;
  imageRejected?: (groupId:string, original:string, replacement?:string) => void;
  membership: (group: string, joined: boolean) => void;
  scopeChanged: (group: string, scope: ReceiveScope) => void;
  failed: (message: string, retryable: boolean, minimumDelay?: number) => void;
};

const attachment = z.object({
  filename:z.string().max(512).optional().catch(undefined),
  file_name:z.string().max(512).optional().catch(undefined),
  content_type: z.string().optional(), url: z.string().max(8192).optional().catch(undefined),
  size: z.int().nonnegative().optional().catch(undefined),
});
const element = z.object({
  msg_idx:z.string().optional().catch(undefined),
  content:z.string().optional().catch(undefined), message_type: z.number().optional(), attachments: z.array(attachment).optional(),
  msg_elements: z.array(z.unknown()).optional(),
});
const displayName = z.string().transform(text => safeText(text.replace(/[\p{Cc}\p{Cf}]/gu,' ').trim()))
  .pipe(z.string().min(1).max(96)).optional().catch(undefined);
const ark = z.object({
  kv:z.array(z.object({key:z.string(),value:z.string().max(2048).optional()})).max(64).optional(),
  meta:z.object({
    detail_1:z.object({qqdocurl:z.string().max(2048).optional()}).optional(),
    news:z.object({jumpUrl:z.string().max(2048).optional()}).optional(),
  }).optional(),
});

// Keep only a recognized public destination. A card's description, template
// and embedded fields cannot become user instructions or launch a fetch.
function cardLink(value:unknown) {
  const card=ark.safeParse(value).data;
  if (!card) return;
  const targets=[card.meta?.detail_1?.qqdocurl,card.meta?.news?.jumpUrl,
    ...(card.kv ?? []).filter(k=>k.key==='#LINK#').map(k=>k.value)];
  for (const raw of targets) {
    const link=raw && shareTarget(raw);
    if (link) return link.url;
  }
}

const incoming = element.extend({
  ark:z.unknown().optional(),
  id: z.string().min(1).max(512), timestamp: z.string(),
  group_openid: openid.optional(), content: z.string().default(''),
  author: z.object({
    member_openid: openid.optional(), user_openid: openid.optional(), bot: z.boolean().optional(),
    username: displayName, member_nickname: displayName,
    member_role: z.enum(['owner','admin','member']).optional().catch(undefined),
    avatar: z.string().transform(value => !!value.trim()).optional().catch(undefined),
  }),
  message_scene:z.object({ext:z.array(z.string()).optional()}).optional().catch(undefined),
  mentions:z.array(z.object({
    is_you:z.boolean().optional(), member_openid:openid.optional().catch(undefined),
    scope:z.string().optional(), bot:z.boolean().optional(),
  })).optional(),
});

export function translate(appId: string, type: string, payload: unknown, voice?: (message: Message) => void) {
  const direct = type === 'C2C_MESSAGE_CREATE';
  if (!direct && type !== 'GROUP_AT_MESSAGE_CREATE' && type !== 'GROUP_MESSAGE_CREATE') return;
  const parsed = incoming.safeParse(payload);
  if (!parsed.success) return;
  const m = parsed.data;
  const userId = direct ? m.author.user_openid : m.author.member_openid;
  const target = direct ? userId : m.group_openid;
  if (!target || !userId || m.author.bot) return;
  const peer: Peer = { kind: direct ? 'friend' : 'group', id: target };
  const mentionedBot = type === 'GROUP_AT_MESSAGE_CREATE' || !!m.mentions?.some(x => x.is_you);
  const timestamp = Date.parse(m.timestamp);
  if (!Number.isFinite(timestamp)) return;
  const attachments: Message['attachments'] = [];
  const images: QQImage[] = [];
  const documents:DocumentSource[]=[];
  const embedded: EmbeddedMessage[] = [];
  const urls = new Map<string,Message['attachments'][number]>();
  let audioCount = 0;
  let remainingElements = 64;
  let clipped = false;
  function attach(kind:string, url?:string, size?:number, path?:string, quoted=false) {
    if (kind === 'voice' || kind === 'audio' || kind.startsWith('audio/')) {
      if (!path && !quoted && audioCount < 32) audioCount++;
      return;
    }
    const previous = url && urls.get(url);
    if (previous && path && previous.path === path) return;
    if (attachments.length >= 32) { clipped = true; return; }
    const asset: Message['attachments'][number] = {id:m.id + '.' + attachments.length,kind};
    if (quoted) asset.quoted = true;
    if (path) asset.path = path;
    attachments.push(asset);
    if (url && (kind === 'image' || kind.startsWith('image/'))) {
      urls.set(url,asset);
      images.push({id:asset.id,url,size});
    }
  }

  const inline = (path:string,kind:string,url?:string) => attach(kind,url,undefined,path,true);
  function collect(item:z.infer<typeof element>, path:string, depth:number, quoted:boolean) {
    const body = item.content?.trim() ?? '';
    const bundle = transcript(body,inline,path);
    if (path) {
      if (embedded.length >= 128) { clipped=true; return ''; }
      const kind = quoted || item.message_type === 103 ? 'quote' :
        bundle || item.message_type === 102 ? 'forward' : 'message';
      if (body || item.attachments?.length || item.msg_elements?.length) embedded.push({
        path,kind,text:bundle ? '〔聊天记录〕' : safeText(normalizeFaces(body,!!item.attachments?.length)),
      });
    }
    if (bundle) {
      const space = 128 - embedded.length;
      embedded.push(...bundle.records.slice(0,space));
      clipped ||= bundle.clipped || bundle.records.length > space;
    }
    for (const raw of item.attachments ?? []) {
      if (raw.url && urls.has(raw.url) && bundle) continue;
      const kind = raw.content_type?.split(';')[0]?.toLowerCase().trim().slice(0,100) || 'file';
      const previousCount=attachments.length;
      attach(kind,raw.url,raw.size,path || undefined,quoted || item.message_type === 103);
      if (!path && !quoted && item.message_type!==103 && raw.url && attachments.length>previousCount &&
          !kind.startsWith('image') && (raw.size??0)<=inputBytes) {
        const format=inputFormat(attachmentName(raw.filename,raw.file_name),kind);
        if (format) {
          try {
            documents.push({id:attachments.at(-1)!.id,format,url:imageUrl(raw.url).href,size:raw.size});
          } catch { /* Attachment metadata is still visible, but no fetch is possible. */ }
        }
      }
    }
    const children = item.msg_elements ?? [];
    if (depth >= 4 && children.length) clipped=true;
    if (depth < 4) {
      for (const [i,next] of children.entries()) {
        if (--remainingElements < 0 || embedded.length >= 128) { clipped=true; break; }
        const child = element.safeParse(next);
        if (!child.success) continue;
        const n = i + 1 + (bundle?.records.length ?? 0);
        collect(child.data, path ? path + '.' + n : String(n), depth + 1,
          quoted || item.message_type === 103 || child.data.message_type === 103);
      }
    }
    return bundle ? '〔合并转发〕' : safeText(normalizeFaces(body,images.length > 0));
  }
  let body = collect(m,'',0,false);
  if (m.message_type!==103 && !embedded.length) {
    const link=cardLink(m.ark);
    if (link && !body.includes(link)) body=[body,link].filter(Boolean).join(' ');
    if (m.content.trimStart().startsWith('{') && m.content.length<=32768) {
      try {
        const target=cardLink(JSON.parse(m.content));
        if (target) body=target;
      } catch { /* ordinary message containing a brace */ }
    }
  }
  const text = body || (embedded.length ? (m.message_type === 103 ? '〔引用消息〕' : '〔聊天记录〕') : '');
  if (!text && !attachments.length && m.attachments?.length) {
    // Voice-only events never reach chat, recognition, or the text profile.
    if (!direct && audioCount) voice?.({
      groupId:['qq',appId,'group',peer.id].join(':'), id:m.id, scopeKind:'group', userId, timestamp, mentionedBot,
      explicit:false, isSelf:false, text:'',
      attachments:Array.from({length:audioCount},(_,i)=>({id:'audio-'+i,kind:'audio'})),
    });
    return;
  }
  if (!text && !mentionedBot && !attachments.length) return;
  const message: Message = {
    id:m.id, groupId:['qq',appId,peer.kind,peer.id].join(':'), userId, timestamp,
    scopeKind:direct ? 'private' : 'group',
    text:text || (mentionedBot && !attachments.length ? '@' : ''),
    explicit:direct, mentionedBot, isSelf:false, attachments,
    ...(embedded.length ? {embedded} : {}), ...(clipped ? {clipped:true as const} : {}),
  };
  const first = element.safeParse(m.msg_elements?.[0]).data;
  const refs = references(m.message_scene?.ext ?? [],m.message_type===103 ? first?.msg_idx : undefined);
  if (m.message_type===103 && !refs?.parent) message.unresolvedQuote = true;
  // A mention, voice transcript or native face label cannot be sent back as plain text.
  const sticker = images.length===1 && /^<faceType\s*=[^<>]+>$/i.test(m.content.trim()) &&
    (text==='〔表情包〕' || /^〔表情：[^〕]+〕$/u.test(text));
  if (sticker && !refs?.parent && !m.ark) message.sticker=true;
  if (m.ark || refs?.parent || m.mentions?.length || m.message_type || m.msg_elements?.length ||
      (m.attachments?.length ?? 0) !== images.length || (!sticker && text !== m.content.trim())) {
    message.noRepeat = true;
  }
  const others = (m.mentions ?? []).filter(p=>!p.is_you);
  const targets = [...new Set(others.flatMap(p=>p.member_openid && !p.bot && p.scope!=='all' ? [p.member_openid] : []))];
  const replyIndex=m.message_scene?.ext?.map(x=>/^(?:msg_idx=|msgIdx:)([a-zA-Z0-9+/=_-]{1,512})$/.exec(x)?.[1]).find(Boolean);
  const sender: QQSender = {
    ...(documents.length && {documents}),
    ...(audioCount && {audioCount}),
    ...(replyIndex && {replyIndex}),
    ...(refs && {refs}),
    ...(targets.length && !direct ? {targets} : {}),
    ...(others.some(p=>!p.member_openid || p.bot || p.scope==='all') ? {ambiguousTarget:true} : {}),
    username:m.author.username, card:direct ? undefined : m.author.member_nickname,
    role:direct ? undefined : m.author.member_role, avatar:m.author.avatar,
  };
  return { peer, message, images, sender };
}

type Json = Record<string, unknown>;
class QQFailure extends Error {
  constructor(message: string, readonly apiCode?: number, readonly status?: number) { super(message); }
}

// Fixed OpenAPI origin. Never follow a redirect with a secret or return a raw error body.
async function api(path: string, token: string, body: Json | undefined, signal: AbortSignal): Promise<Json> {
  const url = 'https://api.bot.qq.com' + path;
  const result = await new Promise<{ status: number; data: Json }>((resolve, reject) => {
    const req = https.request(url, {
      agent: qqAgent(url), method: body ? 'POST' : 'GET',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Pot/0.1',
        ...(token ? { Authorization: 'QQBot ' + token } : {}) },
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 1048576) return res.destroy(new Error('Oversize response'));
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, data: JSON.parse(Buffer.concat(chunks, size).toString('utf8')) }); }
        catch { reject(new QQFailure('腾讯接口返回异常，HTTP ' + res.statusCode, undefined, res.statusCode)); }
      });
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
  const code = Number(result.data?.code ?? 0);
  if (code || result.status < 200 || result.status >= 300) {
    const hint = !token ? '请检查 AppID、AppSecret 和机器人状态。' : '请检查机器人权限与 IP 白名单。';
    throw new QQFailure('腾讯接口拒绝请求（' + (code || 'HTTP ' + result.status) + '）。' + hint, code || result.status, result.status);
  }
  return result.data;
}

function connectSocket(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'wss:' || url.username || url.password || url.port ||
      !['api.bot.qq.com', 'api.sgroup.qq.com'].includes(url.hostname)) {
    throw new QQFailure('腾讯返回了未识别的网关地址。');
  }
  return new WebSocket(url, { agent: qqAgent(url.href), perMessageDeflate: false, handshakeTimeout: 10000, maxPayload: 1048576 });
}

export class QQGateway implements OutputAdapter {
  private readonly abort = new AbortController();
  private socket?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private deadline?: NodeJS.Timeout;
  private token = '';
  private refreshAt = 0;
  private readonly tokens = new SingleFlight<'access', string>();
  private readonly account: Credentials;
  private readonly hooks: Hooks;
  private readonly transport: { api: typeof api; connectSocket: typeof connectSocket };

  constructor(account: Credentials, hooks: Hooks, transport = { api, connectSocket }) {
    this.account = account;
    this.hooks = hooks;
    this.transport = transport;
  }

  private async accessToken() {
    this.abort.signal.throwIfAborted();
    if (Date.now() < this.refreshAt) return this.token;
    return this.tokens.run('access', this.abort.signal, signal => this.refreshToken(signal));
  }

  private async refreshToken(signal: AbortSignal) {
    const { appId, appSecret } = this.account;
    const data = await this.transport.api('/app/getAppAccessToken', '',
      { appId, clientSecret: appSecret }, signal);
    signal.throwIfAborted();
    if (typeof data.access_token !== 'string' || !data.access_token) throw new QQFailure('未获取到腾讯访问凭据。');
    this.token = data.access_token;
    const ttl = Number(data.expires_in);
    const lifetime = Number.isFinite(ttl) && ttl > 0 ? ttl : 300;
    this.refreshAt = Date.now() + (lifetime - Math.min(55, lifetime / 2)) * 1000;
    return this.token;
  }

  private fail(reason: string, retryable = true, minimumDelay = 0) {
    if (this.abort.signal.aborted) return;
    this.close();
    this.hooks.failed(reason, retryable, minimumDelay);
  }

  async start(session: QQSession = {}) {
    const reset = () => {
      session.id = session.name = session.seq = undefined;
    };
    if (session.appId !== this.account.appId) {
      reset();
      session.appId = this.account.appId;
      session.refreshed = false;
    }
    try {
      const token = await this.accessToken();
      const { url } = await this.transport.api('/gateway', token, undefined, this.abort.signal);
      if (this.abort.signal.aborted) return;
      if (typeof url !== 'string') throw new QQFailure('没有可用的 WebSocket 网关，请检查事件订阅模式。');
      const socket = this.socket = this.transport.connectSocket(url);
      let waiting = false;
      let online = false;
      let resuming = false;
      this.deadline = setTimeout(() => {
        if (resuming) reset();
        this.fail('腾讯网关未就绪，请检查 WebSocket 事件订阅。');
      }, 15000);
      socket.on('error', () => this.fail('QQ 网关连接失败，请检查网络和 WebSocket 设置。'));
      socket.once('close', code => {
        if (this.abort.signal.aborted) return;
        if (code === 4006 || code === 4007 || (code >= 4900 && code <= 4913)) reset();
        // A token may have expired. Each new gateway obtains a fresh one.
        const fatal = [4010, 4011, 4013, 4014, 4914, 4915].includes(code) ||
          (code === 4004 && session.refreshed);
        if (code === 4004) session.refreshed = true;
        this.fail('QQ 网关已断开（' + code + '）。', !fatal, code === 4008 ? 60000 : 0);
      });
      const connected = () => {
        clearTimeout(this.deadline);
        session.refreshed = false;
        online = true;
        this.hooks.online(session.name || 'QQ 机器人');
      };
      socket.on('message', raw => {
        if (this.abort.signal.aborted || socket.readyState !== WebSocket.OPEN) return;
        let f;
        try { f = JSON.parse(raw.toString()); } catch { return; }
        if (f?.op === 10 && !this.heartbeat) {
          const ms = Number(f.d?.heartbeat_interval);
          if (!Number.isInteger(ms) || ms < 1000 || ms > 300000) return this.fail('网关心跳周期异常。', false);
          const authorization = 'QQBot ' + token;
          resuming = !!session.id && session.seq !== undefined;
          socket.send(JSON.stringify(resuming
            ? { op: 6, d: { token: authorization, session_id: session.id, seq: session.seq } }
            : { op: 2, d: { token: authorization, intents: 1 << 25,
                shard: [0, 1], properties: { $os: process.platform, $browser: 'Pot', $device: 'Pot' } } }));
          this.heartbeat = setInterval(() => {
            if (waiting || socket.readyState !== WebSocket.OPEN) return this.fail('QQ 网关心跳超时。');
            waiting = true;
            socket.send(JSON.stringify({ op: 1, d: session.seq ?? null }));
          }, ms);
        } else if (f?.op === 11) waiting = false;
        else if (f?.op === 7 || f?.op === 9) {
          if (f.op === 9 && f.d !== true) reset();
          this.fail('腾讯网关要求重新连接。', true, f.op === 9 ? 3000 : 0);
        } else if (f?.op === 0 && this.heartbeat) {
          const seq = Number.isSafeInteger(f.s) && f.s >= 0 ? f.s as number : undefined;
          if (!online && f.t === 'READY') {
            session.id = typeof f.d?.session_id === 'string' ? f.d.session_id : undefined;
            session.seq = seq;
            session.name = String(f.d?.user?.username || 'QQ 机器人').slice(0, 48);
            return connected();
          }
          if (!online && !resuming) return;
          // A resumed gateway can replay dispatches before the RESUMED marker.
          if (seq !== undefined && session.seq !== undefined && seq <= session.seq && f.t !== 'RESUMED') return;
          if (seq !== undefined) session.seq = Math.max(session.seq ?? 0, seq);
          if (!online) connected();
          if (f.t === 'RESUMED' || f.t === 'READY' || this.abort.signal.aborted) return;
          if (f.t === 'GROUP_BOT_RECV_SCOPE_CHANGE') {
            const group = openid.safeParse(f.d?.group_openid);
            const scope = receiveScope.safeParse(f.d?.recv_msg_setting);
            if (group.success && scope.success) this.hooks.scopeChanged(group.data, scope.data);
            return;
          }
          if (f.t === 'GROUP_ADD_ROBOT' || f.t === 'GROUP_DEL_ROBOT') {
            const group = openid.safeParse(f.d?.group_openid);
            if (group.success) this.hooks.membership(group.data, f.t === 'GROUP_ADD_ROBOT');
            return;
          }
          const event = translate(this.account.appId, f.t, f.d, this.hooks.voice);
          if (event) this.hooks.receive(event.peer, event.message, event.images, event.sender);
          else if ((f.t === 'GROUP_MESSAGE_CREATE' || f.t === 'GROUP_AT_MESSAGE_CREATE') && !f.d?.author?.bot) {
            // Even a voice-only message, which is not transcribed, ends a run.
            const group = openid.safeParse(f.d?.group_openid);
            if (group.success) this.hooks.interruptRepeat?.('qq:' + this.account.appId + ':group:' + group.data);
          }
        }
      });
    } catch (err) {
      const status = err instanceof QQFailure ? err.status ?? err.apiCode ?? 0 : 0;
      const transient = !(err instanceof QQFailure) || status === 408 || status === 429 || (status >= 500 && status < 600);
      this.fail(err instanceof QQFailure ? err.message : '无法连接腾讯接口，请检查 QQ 网络设置。', transient, status === 429 ? 60000 : 0);
    }
  }

  async groupScope(id: string): Promise<ReceiveScope> {
    if (!this.token || !openid.safeParse(id).success) return 'unknown';
    try {
      const state = await this.transport.api('/v2/groups/' + id + '/bot_state', await this.accessToken(),
        undefined, this.abort.signal);
      return receiveScope.safeParse(state.recv_msg_setting).data ?? 'unknown';
    } catch (err) {
      return err instanceof QQFailure && err.apiCode === 11253 ? 'restricted' : 'unknown';
    }
  }

  async groupName(id: string): Promise<string | undefined> {
    if (!this.token || !openid.safeParse(id).success) return;
    try {
      const info = await this.transport.api('/v2/groups/' + id + '/info', await this.accessToken(),
        undefined, this.abort.signal);
      if (info.group_openid === id) return displayName.parse(info.group_name);
    } catch {
      // Some bots cannot read group information. Keep the conversation usable.
    }
  }

  async send(reply: Reply, signal: AbortSignal) {
    const [prefix, app, kind, target, ...extra] = reply.groupId.split(':');
    if (prefix !== 'qq' || app !== this.account.appId || !['friend', 'group'].includes(kind ?? '') ||
        !target || extra.length || !openid.safeParse(target).success || (!reply.proactive && !reply.replyToId)) {
      throw new BridgeError('QQ_TARGET', 'Invalid reply destination.');
    }
    if (!this.hooks.allowReply(reply.groupId)) throw new BridgeError('QQ_DENIED', 'Reply blocked by group policy.');
    const content = reply.segments.filter(s => s.type === 'text').map(s => s.text).join('\n');
    const images=reply.segments.filter(s=>s.type==='image');
    const image=images[0]?.data;
    const voice=reply.segments.find(s=>s.type==='voice');
    const document=reply.segments.find(s=>s.type==='document');
    if (document && (reply.proactive || reply.segments.length!==1 || !validDocument(document)))
      throw new BridgeError('QQ_MEDIA','Invalid document.');
    if (reply.segments.some(s=>s.type==='asset') || images.length>1 ||
        (voice && reply.segments.length!==1) || (!voice&&!image&&!document&&!content.trim())) {
      throw new BridgeError('QQ_MEDIA','Invalid reply segments.');
    }
    const base = '/v2/' + (kind === 'group' ? 'groups' : 'users') + '/' + target;
    const abort=AbortSignal.any([this.abort.signal,signal]);
    const checkReply=()=>{
      if (abort.aborted || !this.hooks.allowReply(reply.groupId)) throw new BridgeError('QQ_DENIED','Reply blocked.');
    };
    try {
      const audio = voice && await qqVoice(voice.data,abort);
      const token = await this.accessToken();
      checkReply();
      const body:Json={msg_type:image||audio||document?7:0};
      if(!reply.proactive){
        body.msg_id=reply.replyToId;
        body.msg_seq=reply.sequence??1;
      }
      if(content.trim())body.content=content.replaceAll('<','＜');
      if(reply.reference)body.message_reference={message_id:reply.reference};
      if(image || audio || document){
        let fileName = document?.name ?? 'voice.silk';
        if(image){
          const mime=imageType(image);
          const sticker=images[0]?.sticker;
          if(image.length>=qqImageLimit || !mime ||
              (!reply.repeat && !sticker && !['image/png','image/jpeg'].includes(mime))) {
            throw new BridgeError('QQ_IMAGE_SIZE','Expected a PNG or JPEG under 5 MiB.');
          }
          fileName=(reply.repeat?'repeat.':sticker?'sticker.':'drawing.')+(mime==='image/jpeg'?'jpg':mime.slice('image/'.length));
        }
        const upload = async (name:string, bytes:Buffer) => {
          checkReply();
          const file=await this.transport.api(base+'/files',token,{
            file_type:document?4:audio?3:1,srv_send_msg:false,file_name:name,
            file_data:bytes.toString('base64'),
          },abort);
          if(typeof file.file_info!=='string'||!file.file_info)throw new BridgeError('QQ_UPLOAD','Missing media receipt.');
          return file.file_info;
        };
        let fileInfo:string;
        try {
          fileInfo=await upload(fileName,document?.data ?? audio ?? image!);
        } catch(error) {
          if (image && error instanceof QQFailure && error.apiCode===850019) {
            // /files never sends the message. Retry this one explicit
            // format rejection, not timeouts or a failed /messages call.
            checkReply();
            const copy=await compatibleImage(image,abort).catch(()=>undefined);
            checkReply();
            const type=copy && imageType(copy);
            this.hooks.imageRejected?.(reply.groupId,imageType(image)!,type);
            if (!copy || !type) throw new ImageUploadRejected();
            fileInfo=await upload(fileName.replace(/\.[^.]+$/,'.'+type.slice('image/'.length)),copy).catch(err=>{
              if (err instanceof QQFailure && err.apiCode===850019) throw new ImageUploadRejected();
              throw err;
            });
          } else {
            if (document && !abort.aborted && this.hooks.allowReply(reply.groupId))
              throw new BridgeError('DOCUMENT_UPLOAD','Document upload failed.');
            if (!audio) throw error;
            if (abort.aborted || !this.hooks.allowReply(reply.groupId)) throw new BridgeError('QQ_DENIED','Voice cancelled.');
            // /files never delivers a message. Only this stage is safe to fall back to text.
            throw new BridgeError('QQ_VOICE_UPLOAD','QQ voice upload failed.');
          }
        }
        checkReply();
        body.media={file_info:fileInfo};
      }
      const result = await this.transport.api(base+'/messages',token,body,abort);
      if (typeof result?.id !== 'string' || !result.id || result.id.length>512) throw new Error('No delivery receipt');
      const info = z.object({ref_idx:z.string()}).safeParse(result.ext_info);
      return { id:result.id, reference:info.success ? references([],info.data.ref_idx)?.parent : undefined };
    } catch (err) {
      if(err instanceof BridgeError) throw err;
      const suffix = err instanceof QQFailure && err.apiCode ? '_' + err.apiCode : '';
      throw new BridgeError('QQ_SEND' + suffix, 'QQ did not confirm delivery.');
    }
  }

  close() {
    clearTimeout(this.deadline);
    clearInterval(this.heartbeat);
    this.abort.abort();
    this.socket?.terminate();
    this.token = '';
  }
}
