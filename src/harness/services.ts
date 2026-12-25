import { mediaDeadline } from './media-retention.js';
import type {
  AssetRef, Evidence, MemoryWriter, Message, SearchBackend,
} from './contracts.js';

// Sequence within a group is defined by arrival order, even for delayed platform events.
export interface MessageStore {
  forget?(groupId:string):void;
  withdraw?(groupId:string,messageId:string):string[];
  append(message: Message): boolean;
  get(groupId: string, id: string): Message | undefined;
  recent(groupId: string, throughId: string, limit: number): Message[];
}

export class InMemoryMessages implements MessageStore {
  private groups = new Map<string, { rows: Message[]; index: Map<string, number>; next: number }>();
  private readonly capacity: number;

  constructor(capacity = Infinity) {
    if (capacity !== Infinity && (!Number.isSafeInteger(capacity) || capacity < 1)) throw new RangeError('Invalid capacity.');
    this.capacity = capacity;
  }

  append(message: Message) {
    let group = this.groups.get(message.groupId);
    if (!group) {
      group = { rows: [], index: new Map(), next: 0 };
      this.groups.set(message.groupId, group);
    }
    if (group.index.has(message.id)) return false;
    mediaDeadline(message);
    const position = group.next++;
    const slot = position % this.capacity;
    const old = group.rows[slot];
    if (old && group.index.get(old.id)===position-this.capacity) group.index.delete(old.id);
    group.index.set(message.id, position);
    group.rows[slot] = message;
    return true;
  }

  forget(groupId:string) {this.groups.delete(groupId);}

  withdraw(groupId:string,messageId:string) {
    const group=this.groups.get(groupId);
    const removed:string[]=[];
    if (!group) return removed;
    for (const m of group.rows) {
      if (m.id!==messageId && m.replyToId!==messageId && m.quoteSourceId!==messageId) continue;
      removed.push(m.id);
      // Pending work may hold this object. Neutralize it in place too.
      m.text='〔消息已撤回〕';
      m.attachments=[];
      m.embedded=undefined;
      m.senderName=undefined;
      m.clipped=true;
      m.noRepeat=true;
      group.index.delete(m.id);
    }
    return removed;
  }

  get(groupId: string, id: string) {
    const group = this.groups.get(groupId);
    const position = group?.index.get(id);
    const message = position === undefined ? undefined : group?.rows[position % this.capacity];
    if (message) mediaDeadline(message);
    return message;
  }

  recent(groupId: string, throughId: string, limit: number) {
    const group = this.groups.get(groupId);
    if (!group) return [];
    const end = (group.index.get(throughId) ?? -1) + 1;
    const start = Math.max(0, end - limit, group.next - this.capacity);
    const result: Message[] = [];
    for (let i = start; i < end; ++i) {
      const message = group.rows[i % this.capacity]!;
      if (group.index.get(message.id)!==i) continue;
      mediaDeadline(message);
      result.push(message);
    }
    return result;
  }
}

export class InMemoryKnowledge implements SearchBackend, MemoryWriter {
  // Proposed memories are never eligible for retrieval without explicit acceptance.
  readonly proposals = new Map<string, Evidence[]>();
  readonly facts = new Map<string, Evidence[]>();

  async propose(groupId: string, proposal: Evidence) {
    const entries = this.proposals.get(groupId) ?? [];
    entries.push(proposal);
    this.proposals.set(groupId, entries);
  }

  available(groupId:string) { return !!this.facts.get(groupId)?.length; }

  async search(groupId: string, query: string) {
    return (this.facts.get(groupId) ?? []).filter(f => f.text.includes(query)).slice(0, 3);
  }
}

// Store only handles returned by trusted providers, never model arguments.
export class GroupAssets {
  private readonly assets = new Map<string, Map<string, AssetRef>>();
  get(groupId:string,id:string) { return this.assets.get(groupId)?.get(id); }
  put(groupId:string,asset:AssetRef) {
    const assets = this.assets.get(groupId) ?? new Map();
    assets.set(asset.id, asset);
    this.assets.set(groupId, assets);
  }
}
