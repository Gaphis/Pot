import { BridgeError } from '../bridge/protocol.js';
import { mediaDeadline } from './media-retention.js';
import type {
  AssetRef, AssetStore, CapabilityRequest, Evidence, MemoryWriter, Message, SearchBackend, TaskRunner,
} from './contracts.js';

// Sequence within a group is defined by arrival order, even for delayed platform events.
export interface MessageStore {
  forget?(groupId:string):void;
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
    if (old) group.index.delete(old.id);
    group.index.set(message.id, position);
    group.rows[slot] = message;
    return true;
  }

  forget(groupId:string) {this.groups.delete(groupId);}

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

  async search(groupId: string, query: string) {
    return (this.facts.get(groupId) ?? []).filter(f => f.text.includes(query)).slice(0, 3);
  }
}

type Worker = (args: CapabilityRequest['args'], signal: AbortSignal) => Promise<AssetRef>;

export class CapabilityRegistry implements TaskRunner, AssetStore {
  private workers = new Map<string, Worker>();
  private assets = new Map<string, Map<string, AssetRef>>();

  register(name: string, worker: Worker) {
    this.workers.set(name, worker);
  }

  supports(name:string) { return this.workers.has(name); }

  get(groupId: string, id: string) {
    return this.assets.get(groupId)?.get(id);
  }

  async run(groupId: string, request: CapabilityRequest, signal: AbortSignal) {
    const worker = this.workers.get(request.capability);
    if (!worker) throw new BridgeError('CAPABILITY_DENIED', 'Capability is not registered.');
    signal.throwIfAborted();
    const asset = await worker(request.args, signal);
    signal.throwIfAborted();
    const assets = this.assets.get(groupId) ?? new Map();
    assets.set(asset.id, asset);
    this.assets.set(groupId, assets);
    return asset;
  }
}
