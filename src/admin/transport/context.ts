import type { ChatSession } from '../session/session.js';
import type { ConversationAccess } from './access.js';
import type { Connection } from './lifecycle.js';
import type { AdminEvents } from '../events.js';

export interface TransportContext {
  state: Connection;
  events: AdminEvents;
  access: ConversationAccess;
  chat: Pick<ChatSession, 'history' | 'receive' | 'withdraw' | 'recordVoice' | 'start' | 'live' | 'sync' | 'forget' | 'forgetSchedules' | 'cancelGroups'>;
  disconnect: (reason?: string, resume?: () => void) => Promise<void>;
}
