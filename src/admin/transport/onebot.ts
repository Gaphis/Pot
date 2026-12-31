import type { TransportContext } from './context.js';
import { existsSync, readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { qqAgent } from '../../network/qq.js';
import { OneBot } from '../../plugin/onebot11/index.js';
import { account, oneBotMaxPayload, settings } from '../../plugin/onebot11/codec.js';
import { InputError, type Identity, type History } from './lifecycle.js';
import type { OneBotHandoff } from '../runtime/ipc.js';
import { atomicText, hash } from '../../shared/storage.js';

const ids = z
  .array(account)
  .max(64)
  .transform((list) => [...new Set(list)]);
const options = z.strictObject({
  mode: z.enum(['forward', 'reverse']),
  url: settings.shape.url.refine((value) => {
    const u = new URL(value);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !!u.port;
  }),
  groups: ids,
  friends: ids,
});
const defaultUrl = 'ws://127.0.0.1:6700/';

// The optional OneBot adapter must not prevent QQ and the rest of the worker
// from starting. Preserve a malformed operator file for manual recovery and
// use a loopback-only default in memory.
export function initialOneBotUrl(file:string) {
  if (!existsSync(file)) return defaultUrl;
  try {
    const value=JSON.parse(readFileSync(file,'utf8'))?.url;
    return options.shape.url.parse(value);
  } catch {
    console.warn('OneBot 默认配置不可用，已使用本机默认地址。');
    return defaultUrl;
  }
}
const connection = options.extend({
  token: z
    .string()
    .max(512)
    .regex(/^[!-~]*$/),
});
type OneBotSession = {
  token: string;
  attempt: number;
  user?: string;
  history?: History;
};

export class OneBotConnection {
  private socket?: WebSocket;
  private timer?: NodeJS.Timeout;
  private onebot?: OneBotSession;
  private persisted=false;
  private grant=0;
  handoff?:(session?:OneBotHandoff)=>void;
  prefs: z.infer<typeof options>;

  constructor(
    private readonly link: TransportContext,
    private readonly file: string,
    initialUrl: string,
  ) {
    const fallback=options.parse({mode:'forward',url:initialUrl,groups:[],friends:[]});
    try {
      this.prefs = existsSync(file)
        ? options.parse(JSON.parse(readFileSync(file,'utf8')))
        : fallback;
      this.persisted=existsSync(file);
    } catch {
      this.prefs=fallback;
      this.link.events.record('log','error','OneBot 本机配置无法读取，已保留原文件并暂用默认设置。');
    }
  }

  publish(commandId?:number) {
    if (commandId!==undefined) this.grant=commandId;
    const state=this.onebot;
    if (!state || !this.handoff) return;
    const {access}=this.link;
    this.handoff({grant:this.grant,token:state.token,binding:hash(JSON.stringify(this.prefs)),user:state.user,
      sending:!!state.user && (access.sending || access.suspendedSending)});
  }

  restore(saved:OneBotHandoff) {
    this.link.state.requireIdle();
    if (!this.persisted || hash(JSON.stringify(this.prefs))!==saved.binding ||
        (this.prefs.mode==='reverse' && !saved.token)) {
      this.handoff?.();
      this.link.events.record('log','error','OneBot 配置已变更，请重新确认连接。');
      return;
    }
    this.link.access.official=false;
    this.grant=saved.grant;
    this.onebot={token:saved.token,user:saved.user,attempt:0};
    this.link.access.stageOneBotReply(!!saved.user && saved.sending);
    this.connectOneBot();
  }

  configure(body: unknown, start: boolean) {
    this.link.state.requireIdle();
    const input = connection.safeParse(body);
    if (!input.success) throw new InputError('请检查本机 WebSocket 地址、端口和白名单中的数字 ID。');
    const { token, ...config } = input.data;
    if (start && config.mode === 'reverse' && !token)
      throw new InputError('反向连接需要填写与协议端一致的访问令牌。');
    atomicText(this.file, JSON.stringify(config, null, 2) + '\n');
    this.link.access.official = false;
    this.prefs = config;
    this.persisted=true;
    this.link.events.record('log', 'system', '接入配置已保存，令牌未写入文件。');
    if (!start) {
      this.link.state.stop('');
      return;
    }
    this.onebot = { token, attempt: 0 };
    this.connectOneBot();
  }

  close(preserve=false) {
    if (!preserve) this.handoff?.();
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    this.onebot = undefined;
    socket?.terminate();
  }

  private connectOneBot() {
    if (!this.onebot) return;
    this.link.state.detail = '';
    if (this.prefs.mode === 'reverse') {
      this.link.state.phase = 'waiting';
      this.link.events.record('log', 'system', '正在等待 OneBot 11 反向连接。');
      return;
    }
    this.link.state.phase = 'connecting';
    this.link.events.record('log', 'system', '正在连接本机协议端。');
    const { token } = this.onebot;
    const { url } = this.prefs;
    this.attach(
      new WebSocket(url, {
        agent: qqAgent(url),
        handshakeTimeout: 6000,
        maxPayload: oneBotMaxPayload,
        perMessageDeflate: false,
        headers: token ? { Authorization: 'Bearer ' + token } : {},
      }),
    );
  }

  accepts(auth: string | undefined) {
    return (
      this.link.state.phase === 'waiting' &&
      !this.socket &&
      !!this.onebot?.token &&
      auth === 'Bearer ' + this.onebot.token
    );
  }

  attach(socket: WebSocket) {
    const session = this.onebot;
    if (!session || this.socket) return socket.terminate();
    this.socket = socket;
    let failed=false;
    const fail = (message: string, retryable = true) => {
      if (failed || this.socket !== socket) return;
      failed=true;
      const history = this.link.chat.history;
      if (history && this.link.state.identity) {
        session.user = this.link.state.identity.id;

        session.history = history;
        if (Date.now() - this.link.state.onlineSince >= 60000) session.attempt = 0;
      }
      const resume = () => {
        this.onebot = session;
        if (this.prefs.mode === 'reverse') {
          this.link.state.phase = 'waiting';
          this.link.state.detail = message + ' 等待协议端重新连接。';
          this.link.events.record('log', 'system', this.link.state.detail);
        } else {
          this.link.state.scheduleRetry(message, session.attempt++, () => this.connectOneBot());
        }
      };
      return this.link.disconnect(message, retryable ? resume : undefined);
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
      this.link.state.phase = 'checking';
      this.link.events.changed();
      this.timer = setTimeout(() => fail('账号检查超时，请使用支持 API 调用的通用 WebSocket 端点。'), 6000);
      let identity: Identity | undefined;
      let online = false;
      const read = (raw: WebSocket.RawData) => {
        if (this.socket !== socket) return;
        let frame;
        try {
          frame = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (frame?.echo !== 'get_login_info' && frame?.echo !== 'get_status') return;
        if (frame?.status !== 'ok' || frame.retcode !== 0)
          return fail('协议端拒绝账号检查，请确认已登录。', false);
        if (frame.echo === 'get_status') {
          const {online:statusOnline,good}=frame.data ?? {};
          if (statusOnline!==true && !(statusOnline==null && good===true))
            return fail('协议端报告账号未上线，请先在协议端登录。');
          online = true;
        } else {
          const result = account.safeParse(String(frame.data?.user_id));
          if (!result.success) return fail('协议端没有返回有效的账号。', false);
          identity = { id: result.data, name: String(frame.data?.nickname ?? '').slice(0, 48) };
        }
        if (!online || !identity) return;
        if (session.user && session.user !== identity.id)
          return fail('协议端账号已变更，请手动确认后重新连接。', false);
        clearTimeout(this.timer);
        socket.off('message', read);

        session.user=identity.id;
        this.link.state.online(identity);
        this.link.access.resume();
        this.publish();
        this.link.events.record(
          'log',
          'system',
          this.link.access.sending ? '已核对原账号，恢复已授权的回复。' : '已确认账号在线，当前仅接收。',
        );
        const adapter = OneBot.attach(
          { ...this.prefs, selfId: identity.id },
          socket,
          (m,documents,images,sender) => {
            if (this.socket === socket) this.link.chat.receive(m,images,{...sender,forward:sender?.forward,...(documents && {documents})});
          },
          () => fail('协议端报告账号已离线。'),
          (group,id,user)=>{
            if (this.socket===socket) this.link.chat.withdraw(group,id,user);
          },
          code=>{
            if (this.socket===socket && code==='CQ_STRING') this.link.events.record('log','error',
              'OneBot 使用了 CQ 码字符串上报，含媒体或 @ 的消息已跳过。请将 message_post_format 改为 array。');
          },
        );

        this.link.chat.start(adapter, session.history, adapter.destinations());
      };
      socket.on('message', read);
      for (const action of ['get_login_info', 'get_status']) {
        if (failed || this.socket!==socket || socket.readyState!==WebSocket.OPEN) {
          fail('协议端在账号检查期间断开。');
          break;
        }
        try {
          socket.send(JSON.stringify({action,echo:action,params:{}}),error=>{
            if(error)fail('协议端在账号检查期间断开。');
          });
        } catch {
          fail('协议端在账号检查期间断开。');
        }
      }
    };
    if (socket.readyState === WebSocket.OPEN) probe();
    else socket.once('open', probe);
  }
}
