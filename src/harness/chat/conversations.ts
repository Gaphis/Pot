import { channelFor } from '../../shared/channel.js';
import { randomUUID } from 'node:crypto';
import { messageSchema, type Message, type Delivery, type AssetRef } from '../contracts.js';
import { redactConversation } from '../commands.js';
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
    redactConversation(message);
    if (!this.messages.append(message)) return false;
    this.order.set(message, ++arrival);
    const { groupId } = message;
    if (channelFor(groupId).scopeKind!=='private') {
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

  mainFor(groupId: string) {
    let history = this.main.get(groupId);
    if (!history) {
      history = this.storage.openHistory?.(groupId, 'main') ?? new GateHistory('main');
      this.main.set(groupId, history);
    }
    return history;
  }

  admit(last: Message, triggers: Message[]) {
    const history = this.mainFor(last.groupId);
    history.admit(triggers, this.position(last));
    return history;
  }

  refresh(message: Message) {
    redactConversation(message);
    this.gates.get(message.groupId)?.refresh(message);
    this.main.get(message.groupId)?.refresh(message);
    this.storage.mentions?.histories.get(message.groupId)?.refresh(message);
  }

  // Do not recreate a forgotten conversation when an old receipt arrives.
  delivered(
    groupId: string,
    history: GateHistory,
    receipt: Delivery | void,
    text: string,
    replyToId?: string,
    attachments?: AssetRef[],
  ) {
    if (this.main.get(groupId) !== history) return;
    const message = messageSchema.parse({
      groupId,
      id: receipt?.id ?? 'sent-' + randomUUID(),
      userId: this.botId,
      isSelf: true,
      replyToId,
      text,
      attachments,
    });
    // Record at delivery time. The same object lets late image descriptions
    // refresh every timeline without treating the reply as a new trigger.
    if (!this.append(message)) return;
    history.append(message);
    return message;
  }

  withdraw(groupId:string,messageId:string) {
    const original=this.messages.get(groupId,messageId);
    const position=original && this.order.get(original);
    const ids=new Set([messageId,...(this.messages.withdraw?.(groupId,messageId) ?? [])]);
    const histories=[
      this.gates.get(groupId) ?? this.storage.openHistory?.(groupId,'interest'),
      this.main.get(groupId) ?? this.storage.openHistory?.(groupId,'main'),
      this.storage.mentions?.histories.get(groupId) ?? this.storage.openHistory?.(groupId,'mention'),
    ];
    let affected=!!original;
    for (const history of histories) if (history?.withdraw(groupId,messageId)) affected=true;
    // Earlier turns could not have seen a later message. If a source
    // has already left the ring buffer, conservatively discard stale work.
    const mayContain=(trigger:string)=>{
      if (!affected) return false;
      const message=this.messages.get(groupId,trigger);
      const at=message && this.order.get(message);
      return !at || !position || at>=position;
    };
    return {ids,mayContain};
  }

  forget(groupId: string) {
    this.gates.delete(groupId);
    this.main.delete(groupId);
    this.storage.mentions?.histories.delete(groupId);
    this.messages.forget?.(groupId);
  }
}
