import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { qqAgent } from '../../network/qq.js';
import { BridgeError } from '../../bridge/protocol.js';
import type { Message, OutputAdapter, Reply } from '../../harness/contracts.js';
import { decode, encode, settings, type Settings } from './codec.js';

/** One forward WebSocket carries both events and API replies. The host sends serially. */
export class OneBot implements OutputAdapter {
  private readonly config: Settings;
  private socket?: WebSocket;
  private sequence = 0;
  private pending?: { echo: string; finish: (error?: string) => void };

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
      if (this.pending && frame?.echo === this.pending.echo) {
        this.pending.finish(frame.status === 'ok' && frame.retcode === 0 ? undefined : 'ONEBOT_SEND');
        return;
      }
      const message = decode(this.config, frame);
      if (message) receive(message);
    });
    socket.once('close', () => this.pending?.finish('ONEBOT_DISCONNECTED'));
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
    this.bind(socket, receive);
    return new Promise<void>((resolve, reject) => {
      const stop = () => socket.terminate();
      socket.once('open', ready);
      socket.on('error', stop);
      socket.once('close', () => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) resolve();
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
    if (this.pending) throw new BridgeError('ONEBOT_BUSY', 'Previous send pending.');
    const echo = String(++this.sequence);
    const frame = JSON.stringify({ ...encode(this.config, reply), echo });
    await new Promise<void>((resolve, reject) => {
      const abort = () => finish('CANCELLED');
      const timer = setTimeout(() => finish('ONEBOT_TIMEOUT'), 10000);
      const finish = (error?: string) => {
        if (this.pending?.echo !== echo) return;
        this.pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) reject(new BridgeError(error, 'OneBot send not confirmed.'));
        else resolve();
      };
      this.pending = { echo, finish };
      signal.addEventListener('abort', abort, { once: true });
      socket.send(frame, err => { if (err) finish('ONEBOT_SEND'); });
    });
  }
}
