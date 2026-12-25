import { retryDelay } from '../../network/retry.js';
import type { ChatSession } from '../session/session.js';
import type { ConversationAccess } from './access.js';
import type { Harness } from '../../harness/harness.js';
import type { AdminEvents } from '../events.js';

export class InputError extends Error {}
export type History = Pick<Harness, 'messages' | 'gateHistories' | 'mainHistories'>;
export type Phase =
  | 'idle'
  | 'waiting'
  | 'pairing'
  | 'connecting'
  | 'checking'
  | 'online'
  | 'retrying'
  | 'disconnecting'
  | 'error';
export type Identity = { id: string; name: string };

// Both transports use the same state transitions and cancellable backoff.
// Socket and login credentials remain private to the transport.
export class Connection {
  phase: Phase = 'idle';
  detail = '';
  identity?: Identity;
  onlineSince = 0;
  private retry?: NodeJS.Timeout;

  constructor(private readonly events: AdminEvents) {}

  requireIdle() {
    if (this.phase !== 'idle' && this.phase !== 'error') throw new InputError('请先断开当前连接。');
  }

  online(identity: Identity) {
    this.phase = 'online';
    this.identity = identity;
    this.detail = '';
    this.onlineSince = Date.now();
  }

  stop(reason: string, phase: Phase = reason ? 'error' : 'idle') {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.phase = phase;
    this.identity = undefined;
    this.detail = reason;
    this.onlineSince = 0;
  }
  scheduleRetry(reason: string, attempt: number, connect: () => void, minimumDelay = 0) {
    clearTimeout(this.retry);
    const delay = Math.max(minimumDelay, retryDelay(attempt));
    this.phase = 'retrying';
    this.detail = reason + ' ' + Math.ceil(delay / 1000) + ' 秒后尝试第 ' + (attempt + 1) + ' 次重连。';
    this.events.record('log', 'system', this.detail);
    this.retry = setTimeout(() => {
      if (this.phase === 'retrying') connect();
    }, delay);
  }
}

export interface TransportContext {
  state: Connection;
  events: AdminEvents;
  access: ConversationAccess;
  chat: Pick<ChatSession, 'history' | 'receive' | 'withdraw' | 'recordVoice' | 'start' | 'live' | 'sync' | 'forget' | 'forgetSchedules' | 'cancelGroups'>;
  disconnect: (reason?: string, resume?: () => void) => Promise<void>;
}
