import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { qqAgent } from '../../network/qq.js';
import { BridgeError } from '../../shared/errors.js';
import type { Delivery, Message, OutputAdapter, Reply } from '../../shared/channel.js';
import type { DocumentSource } from '../../shared/documents.js';
import { decode, decodeRecall, encode, settings, type Settings } from './codec.js';

export type Recall = (group:string,messageId:string,userId:string)=>void;
type Receive=(message:Message,documents?:DocumentSource[])=>void;

// A quiet room still answers WebSocket ping. A dead peer may never emit
// either an application heartbeat or a TCP close.
function watchSocket(socket:WebSocket) {
  let missed=0;
  const alive=()=>{missed=0;};
  socket.on('pong',alive);
  socket.on('message',alive);
  const timer=setInterval(()=>{
    if (socket.readyState!==WebSocket.OPEN) return;
    if (++missed>=3) return socket.terminate();
    try { socket.ping(); } catch { socket.terminate(); }
  },30000);
  timer.unref();
  socket.once('close',()=>{
    clearInterval(timer);
    socket.off('message',alive);
    socket.off('pong',alive);
  });
}

/** One WebSocket carries events and replies for multiple independent conversations. */
export class OneBot implements OutputAdapter {
  private readonly config: Settings;
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<string, (error?: string, receipt?: Delivery) => void>();

  private constructor(config: Settings) { this.config = config; }

  static attach(config: Settings, socket: WebSocket, receive:Receive, offline?: () => void, recall?: Recall) {
    const adapter = new OneBot(config);
    adapter.bind(socket, receive, offline, recall);
    return adapter;
  }

  private bind(socket: WebSocket, receive:Receive, offline?: () => void, recall?: Recall) {
    this.socket = socket;
    watchSocket(socket);
    socket.on('message', (raw, binary) => {
      if (binary || socket.readyState !== WebSocket.OPEN) return;
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (frame?.post_type === 'meta_event') {
        if (frame.meta_event_type === 'heartbeat' && frame.status?.online === false) offline?.();
        return;
      }
      if (frame?.post_type==='notice') {
        const event=decodeRecall(this.config,frame);
        if (event) recall?.(event.groupId,event.messageId,event.userId);
        return;
      }
      const finish = this.pending.get(frame?.echo);
      if (finish) {
        const id = frame.data?.message_id;
        const receipt = (Number.isSafeInteger(id) || (typeof id === 'string' && /^-?\d{1,20}$/.test(id)))
          ? {id:String(id)} : undefined;
        finish(frame.status === 'ok' && frame.retcode === 0 ? undefined :
          frame.status==='failed' && frame.retcode===1404 ? 'UNSUPPORTED_ACTION' : 'ONEBOT_SEND', receipt);
        return;
      }
      const documents:DocumentSource[]=[];
      const message = decode(this.config, frame,documents);
      if (message) receive(message,documents.length?documents:undefined);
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

  listen(receive:Receive, ready: () => void, signal: AbortSignal, recall?: Recall) {
    const token = process.env.ONEBOT_ACCESS_TOKEN;
    const socket = new WebSocket(this.config.url, {
      agent: qqAgent(this.config.url),
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      maxPayload: 128 * 1024, handshakeTimeout: 10000, perMessageDeflate: false,
    });
    this.bind(socket, receive, () => socket.terminate(),recall);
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
    // Media is sent inline as base64. The peer may upload it before ACK.
    const timeoutMs = reply.segments.some(s=>s.type==='image'||s.type==='document') ? 25_000 : 10_000;
    return new Promise<Delivery | void>((resolve, reject) => {
      const abort = () => finish('CANCELLED');
      const timer = setTimeout(() => finish('ONEBOT_TIMEOUT'), timeoutMs);
      const finish = (error?: string, receipt?: Delivery) => {
        if (!this.pending.delete(echo)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error) {
          const code=error==='UNSUPPORTED_ACTION'
            ? reply.segments[0]?.type==='document' ? 'DOCUMENT_UPLOAD' : 'ONEBOT_SEND'
            : error;
          reject(new BridgeError(code,'OneBot send not confirmed.'));
        }
        else resolve(receipt);
      };
      this.pending.set(echo, finish);
      signal.addEventListener('abort', abort, { once: true });
      try { socket.send(frame, err => { if (err) finish('ONEBOT_SEND'); }); }
      catch { finish('ONEBOT_SEND'); }
    });
  }
}
