import { randomUUID } from 'node:crypto';
import { messageSchema, type Message, type Delivery } from '../contracts.js';
import { GateHistory } from '../gate-history.js';
import { InMemoryMessages } from '../services.js';
import type { HarnessPorts } from '../ports.js';

type Storage = Pick<
  HarnessPorts,
  'messages' | 'gateHistories' | 'mainHistories' | 'openHistory' | 'mentions'
>;

// Automatic reconnects can reuse histories created by an earlier Harness.
let arrival = 0;

export class Conversations {
  readonly messages;
  readonly main;
  readonly gates;
  private readonly order = new WeakMap<Message, number>();

  constructor(
    private readonly botId: string,
    private readonly storage: Storage,
  ) {
    this.messages = storage.messages ?? new InMemoryMessages();
    this.main = storage.mainHistories ?? new Map<string, GateHistory>();
    this.gates = storage.gateHistories ?? new Map<string, GateHistory>();
  }

  append(message: Message) {
    if (!this.messages.append(message)) return false;
    this.order.set(message, ++arrival);
    const { groupId } = message;
    if (!/^(qq:[^:]+:friend|ob11:[^:]+:private):/.test(groupId)) {
      let history = this.gates.get(groupId);
      if (!history) {
        history = this.storage.openHistory?.(groupId, 'interest') ?? new GateHistory();
        this.gates.set(groupId, history);
      }
      this.storage.mentions?.observe(message, history);
      history.append(message);
    }
    return true;
  }

  position(message: Message) {
    return this.order.get(message)!;
  }

  recent(last: Message, triggers: Message[], limit: number) {
    if (!limit) return [];
    const ids = new Set(triggers.map((m) => m.id));
    return this.messages
      .recent(last.groupId, last.id, limit + triggers.length)
      .filter((m) => !ids.has(m.id))
      .slice(-limit);
  }

  admit(last: Message, triggers: Message[]) {
    let history = this.main.get(last.groupId);
    if (!history) {
      history = this.storage.openHistory?.(last.groupId, 'main') ?? new GateHistory('main');
      this.main.set(last.groupId, history);
    }
    history.admit(triggers, this.position(last));
    return history;
  }

  refresh(message: Message) {
    this.gates.get(message.groupId)?.refresh(message);
    this.main.get(message.groupId)?.refresh(message);
    this.storage.mentions?.histories.get(message.groupId)?.refresh(message);
  }

  // Do not recreate a forgotten conversation when an old receipt arrives.
  delivered(
    groupId: string,
    history: GateHistory | undefined,
    receipt: Delivery | void,
    text: string,
    replyToId?: string,
  ) {
    if (!history || this.main.get(groupId) !== history) return;
    history.append(
      messageSchema.parse({
        groupId,
        id: receipt?.id ?? 'sent-' + randomUUID(),
        userId: this.botId,
        isSelf: true,
        replyToId,
        text,
      }),
    );
  }

  forget(groupId: string) {
    this.gates.delete(groupId);
    this.main.delete(groupId);
    this.storage.mentions?.histories.delete(groupId);
    this.messages.forget?.(groupId);
  }
}
