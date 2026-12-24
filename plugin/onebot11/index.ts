import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { qqAgent } from '../../network/qq.js';
import { BridgeError } from '../../bridge/protocol.js';
import type { Delivery, Message, OutputAdapter, Reply } from '../../harness/contracts.js';
import { decode, encode, settings, type Settings } from './codec.js';

/** One WebSocket carries events and replies for multiple independent conversations. */
export class OneBot implements OutputAdapter {
  private readonly config: Settings;
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<string, (error?: string, receipt?: Delivery) => void>();

  private constructor(config: Settings) { this.config = config; }

  static attach(config: Settings, socket: WebSocket, receive: (m: Message) => void, offline?: () => void) {
    const adapter = new OneBot(config);
    adapter.bind(socket, receive, offline);
    return adapter;
  }

  private bind(socket: WebSocket, receive: (m: Message) => void, offline?: () => void) {
    this.socket = socket;
    socket.on('message', (raw, binary) => {
      if (binary || socket.readyState !== WebSocket.OPEN) return;
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (frame?.post_type === 'meta_event') {
        if (frame.meta_event_type === 'heartbeat' && frame.status?.online === false) offline?.();
        return;
      }
      const finish = this.pending.get(frame?.echo);
      if (finish) {
        const id = frame.data?.message_id;
        const receipt = (Number.isSafeInteger(id) || (typeof id === 'string' && /^-?\d{1,20}$/.test(id)))
          ? {id:String(id)} : undefined;
        finish(frame.status === 'ok' && frame.retcode === 0 ? undefined : 'ONEBOT_SEND', receipt);
        return;
      }
      const message = decode(this.config, frame);
      if (message) receive(message);
    });
    socket.once('close', () => {
      for (const finish of this.pending.values()) finish('ONEBOT_DISCONNECTED');
    });
  }

  destinations(){
    const {selfId,groups,friends}=this.config;
    return [...groups.map(id=>'ob11:'+selfId+':group:'+id),...friends.map(id=>'ob11:'+selfId+':private:'+id)];
  }

  static async load(path: string) {
    try {
      return new OneBot(settings.parse(JSON.parse(await readFile(path, 'utf8'))));
    } catch {
      throw new BridgeError('ONEBOT_CONFIG', 'Check endpoint, account and allowlists.');
    }
  }

  listen(receive: (m: Message) => void, ready: () => void, signal: AbortSignal) {
    const token = process.env.ONEBOT_ACCESS_TOKEN;
    const socket = new WebSocket(this.config.url, {
      agent: qqAgent(this.config.url),
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      maxPayload: 128 * 1024, handshakeTimeout: 10000, perMessageDeflate: false,
    });
    this.bind(socket, receive, () => socket.terminate());
    return new Promise<void>((resolve, reject) => {
      const stop = () => socket.terminate();
      let denied = false;
      socket.once('open', ready);
      socket.once('unexpected-response', (_, response) => {
        denied = response.statusCode === 401 || response.statusCode === 403;
        response.resume();
        stop();
      });
      socket.on('error', stop);
      socket.once('close', () => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) resolve();
        else if (denied) reject(new BridgeError('ONEBOT_AUTH', 'OneBot rejected the token.'));
        else reject(new BridgeError('ONEBOT_DISCONNECTED', 'OneBot disconnected.'));
      });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  }

  async send(reply: Reply, signal: AbortSignal) {
    signal.throwIfAborted();
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) throw new BridgeError('ONEBOT_DISCONNECTED', 'Not connected.');
    const echo = String(++this.sequence);
    const frame = JSON.stringify({ ...encode(this.config, reply), echo });
    return new Promise<Delivery | void>((resolve, reject) => {
      const abort = () => finish('CANCELLED');
      const timer = setTimeout(() => finish('ONEBOT_TIMEOUT'), 10000);
      const finish = (error?: string, receipt?: Delivery) => {
        if (!this.pending.delete(echo)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) reject(new BridgeError(error, 'OneBot send not confirmed.'));
        else resolve(receipt);
      };
      this.pending.set(echo, finish);
      signal.addEventListener('abort', abort, { once: true });
      socket.send(frame, err => { if (err) finish('ONEBOT_SEND'); });
    });
  }
}
