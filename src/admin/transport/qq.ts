import type { TransportContext } from './context.js';
import { Worker } from 'node:worker_threads';
import { QQGateway, credentialsSchema, type Credentials, type QQSession } from '../../plugin/qq/gateway.js';
import { InputError, type History } from './lifecycle.js';
import { gateLabel } from '../events.js';
import type { QQLoginStore } from '../qq-login.js';

interface Resume {
  attempt?: number;
  history?: History;
  session?: QQSession;
}

export class QQConnection {
  private timer?: NodeJS.Timeout;
  private worker?: Worker;
  private saved = { appId: '', autoConnect: false, warning: '' };
  private gateway?: QQGateway;
  qr?: boolean[][];

  constructor(
    private readonly link: TransportContext,
    private readonly store: QQLoginStore,
    private readonly markdownCards=()=>true,
  ) {}

  get busy() {
    return !!this.gateway || !!this.worker;
  }
  get login() {
    return { ...this.saved, exists: this.store.exists };
  }

  start(input?: unknown) {
    this.link.state.requireIdle();
    const login = input === undefined ? undefined : credentialsSchema.parse(input);
    this.link.access.official = true;
    this.link.access.peers = [];
    this.link.state.detail = '';
    if (login) this.connectOfficial(login);
    else this.pair();
  }

  async forget() {
    if (!this.link.access.official) this.link.state.requireIdle();
    for (const group of this.link.access.knownGroups()) this.link.chat.forget(group);
    this.store.forget();
    this.saved = { appId: '', autoConnect: false, warning: '' };
    await this.link.disconnect();
    this.link.events.record('log', 'system', '已清除本机 QQ 登录凭据，保留白名单。');
  }

  pauseAutoLogin() {
    if (!this.saved.autoConnect) return;
    try {
      this.store.setAutoConnect(false);
      this.saved.autoConnect = false;
    } catch {
      this.saved.warning = '无法保存暂停状态，重启服务可能再次连接。';
      this.link.events.record('log', 'error', this.saved.warning);
    }
  }

  close() {
    clearTimeout(this.timer);
    const worker = this.worker;
    this.worker = this.qr = undefined;
    if (worker) void worker.terminate();
    const gateway = this.gateway;
    this.gateway = undefined;
    gateway?.close();
  }

  replaceAccess(input: unknown) {
    const gateway = this.gateway;
    if (!gateway) throw new InputError('请先连接 QQ 官方机器人。');
    const { access, chat } = this.link;
    const removed = access.replaceLegacy(input);
    for (const id of removed) chat.forgetSchedules(id);
    const previous = chat.live;
    chat.start(gateway);
    return previous?.stop();
  }

  restore(startup = true) {
    if (!startup) this.link.state.requireIdle();
    if (!this.store.exists) {
      if (startup) return;
      throw new InputError('没有本机登录记录，请重新扫码。');
    }
    this.link.access.official = true;
    this.link.access.peers = [];
    this.link.state.detail = '';
    try {
      const { login, autoConnect } = this.store.load();
      this.saved = { appId: login.appId, autoConnect, warning: '' };
      if (startup && !autoConnect) {
        this.link.events.record('log', 'system', '已保存登录，保持手动断开状态。');
        return;
      }
      this.connectOfficial(login, true);
    } catch {
      this.link.state.phase = 'error';
      this.link.state.detail = '无法解密本机凭据。请使用原系统账户，或重新扫码绑定。';
      this.saved = { appId: '', autoConnect: false, warning: this.link.state.detail };
      this.link.events.record('log', 'error', this.link.state.detail);
    }
  }

  private pair() {
    const worker = (this.worker = new Worker(new URL('../../plugin/qq/bind.js', import.meta.url), {
      env: {},
      execArgv: [],
    }));
    this.link.state.phase = 'pairing';
    this.link.events.record('log', 'system', '正在向腾讯申请扫码绑定。');
    const fail = () => {
      if (this.worker === worker)
        void this.link.disconnect('扫码授权未完成，请重试或使用 AppID 和 AppSecret。');
    };
    this.timer = setTimeout(fail, 180000);
    worker.on('error', fail);
    worker.on('exit', fail);
    worker.on('message', (frame) => {
      if (this.worker !== worker) return;
      if (frame.qr || frame.expired) {
        this.qr = frame.qr;
        this.link.events.changed();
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

  private connectOfficial(login: Credentials, fromStore = false, resume: Resume = {}) {
    const {
      attempt = 0,
      session = {},
      history,
    } = resume;
    const { access, chat, state, events } = this.link;
    if (fromStore) access.restoring(login.appId);
    state.phase = 'checking';
    state.detail = '';
    events.record('log', 'system', '正在验证 QQ 机器人并连接腾讯网关。');
    let onlineAt = 0;
    let hasSavedLogin = fromStore;
    const gateway = new QQGateway(login, {
      markdownCards:this.markdownCards,
      online: (name) => {
        if (this.gateway !== gateway) return;
        onlineAt = Date.now();
        try {
          if (!fromStore) this.store.save(login);
          else if (!this.saved.autoConnect) this.store.setAutoConnect(true);
          hasSavedLogin = true;
          this.saved = { appId: login.appId, autoConnect: true, warning: '' };
          events.record(
            'log',
            'system',
            fromStore ? '已恢复 QQ 官方机器人登录。' : 'QQ 登录凭据已加密保存在本机。',
          );
        } catch {
          this.saved.warning = '当前连接有效，但无法保存本次登录，请检查系统凭据保护及文件权限。';
          events.record('log', 'error', this.saved.warning);
        }

        access.connect(gateway, login.appId);
        state.online({ name, id: login.appId });
        access.resume();
        if (access.monitoring && !access.managed) void access.checkScopes();
        chat.start(gateway, history);
        events.record('log', 'system', '腾讯网关已就绪。只有白名单消息会进入模型。');
      },
      allowReply: (groupId) => this.gateway === gateway && access.replyGranted(groupId),
      imageRejected: (groupId,original,replacement) => events.record('log','note',
        gateLabel(groupId) + ' · QQ 拒绝图片格式（850019） · ' + original +
        (replacement ? ' → 临时转换为 ' + replacement + ' 重新上传' : ' · 未能生成兼容图片')),
      interruptRepeat: (groupId) => {
        if (this.gateway === gateway) chat.live?.repeater.interrupt(groupId);
      },
      scopeChanged: (id, scope) => {
        if (this.gateway !== gateway || !access.qq.gateGroups.includes(id)) return;
        access.scopes.set(id, scope);
        events.record('log', 'system', '仅门控群接收范围已更新 · ' + scope);
      },
      membership: (id, joined) => {
        if (this.gateway !== gateway) return;

        let groupId: string;
        try { groupId=access.membership(id, joined); }
        catch {
          groupId='qq:'+login.appId+':group:'+id;
          events.record('log','error','退群权限未能写入磁盘。当前已停止读写，请在重启前检查并重新保存权限。');
        }
        if (!joined) {
          chat.forget(groupId);
          chat.sync();
        }
        events.record(
          'log',
          'system',
          '腾讯已确认机器人' + (joined ? '加入群聊' : '退出群聊') + ' · ' + gateLabel(groupId),
        );
      },
      receive: (peer, message, images, sender) => {
        if (this.gateway !== gateway || message.groupId !== ['qq', login.appId, peer.kind, peer.id].join(':'))
          return;
        if (!access.has(message.groupId)) return access.discover(peer);
        if (access.managed && !access.canRead(message.groupId)) return;
        if (peer.kind === 'group') access.refreshIfDue(message.groupId);
        chat.receive(message, images, sender);
      },
      failed: (reason, retryable, minimumDelay = 0) => {
        if (this.gateway !== gateway) return;
        const index = onlineAt && Date.now() - onlineAt >= 60000 ? 0 : attempt;
        // Snapshot only recoverable state, before disconnect retires the host.
        const next: Resume = {
          session,
          attempt: index + 1,
          history: chat.history ?? history,
        };
        const resume = () =>
          state.scheduleRetry(
            reason,
            index,
            () => this.connectOfficial(login, hasSavedLogin, next),
            minimumDelay,
          );
        return this.link.disconnect(reason, retryable ? resume : undefined);
      },
    });
    this.gateway = gateway;
    void gateway.start(session);
  }
}
