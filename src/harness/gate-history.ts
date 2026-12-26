import { redactCredentials } from '../shared/sensitive-text.js';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BridgeError, type TokenUsage } from '../shared/errors.js';
import { maxFrameBytes } from '../shared/model-contract.js';
import { mediaMaxAge } from '../shared/media.js';
import { historyWindow, type HistoryWindow } from './history-window.js';
import { mediaDeadline } from './media-retention.js';
import type { Message, Trigger } from './contracts.js';
import { savedTopics, TopicInterest } from './topic-interest.js';

import { boundedText, digestHistory, type Compaction, type GateSummary } from './gate-summary.js';

// Allow room for the JSONL envelope and any escaped model name.
const frameBytes = maxFrameBytes - 4096;
const threshold = 0.9;
const overhead = 128;
function prefix(summary?: GateSummary, window?: {omitted:number; linked:number; excerpts:string}) {
  const covered = window ? window.omitted + window.linked : 0;
  if (!summary && !covered) return '{"messages":[';
  return '{"historySummary":' + JSON.stringify({
    covered: (summary?.covered ?? 0) + covered,
    text: summary?.text ?? window?.excerpts,
    excerpts: summary && window?.excerpts || undefined,
  }) + ',"messages":[';
}

function escapedBytes(value: string) {
  return Buffer.byteLength(JSON.stringify(value)) - 2;
}

export function shortId(value: string, group: string) {
  if (value.length <= 12) return value;
  return '#' + createHash('sha256').update(JSON.stringify([group, value])).digest('base64url').slice(0, 12);
}

function encode(message: Message, seq: number, text = message.text, minimal = false) {
  const expires = mediaDeadline(message);
  const ref = (id: string) => shortId(id, message.groupId);
  const id = ref(message.id);
  const timestamp = Math.floor(message.timestamp / 1000);
  const json = JSON.stringify({
    id, userId: minimal ? undefined : ref(message.userId),
    senderName: minimal ? undefined : message.senderName,
    timestamp: minimal ? undefined : timestamp,
    isSelf: message.isSelf || undefined,
    unresolvedQuote: message.unresolvedQuote,
    replyToId: !minimal && message.replyToId ? ref(message.replyToId) : undefined,
    embedded: minimal ? undefined : message.embedded,
    clipped: message.clipped || (minimal && message.embedded ? true : undefined),
    attachments: !minimal && message.attachments.length
      ? message.attachments.map(a => ({
        kind: a.kind, id: ref(a.id), description: a.description, quoted: a.quoted, path:a.path,
      })) : undefined,
    text,
  });
  const self = message.isSelf ? {id, timestamp} : undefined;
  return { seq, id, json, self, expires, bytes: Buffer.byteLength(json) + 1, wire: escapedBytes(json) + 1 };
}

type Row = ReturnType<typeof encode>;
type Checkpoint = { first: number; last: number; tokens: number };
export type Timeline = 'interest' | 'main' | 'mention';
const savedTimeline = z.strictObject({
  version: z.literal(1), mode: z.enum(['interest','main','mention']),
  session: z.uuidv4(), compact: z.uuidv4(),
  summary: z.object({
    covered: z.int().nonnegative(), text: z.string().max(4096),
    media: z.strictObject({until:z.int().nonnegative(),fallback:z.string().max(4096)}).optional(),
  }).optional(),
  rows: z.array(z.string()),
  media: z.array(z.tuple([z.int().nonnegative(), z.int().nonnegative()])).optional(),
  topics: savedTopics.optional(),
});

// Only used when the current triggers alone exceed the remaining budget. Keep valid JSON
// and all trigger IDs, clipping text at Unicode boundaries, never the serialized object.
function fit(message: Message, seq: number, budget: number): Row {
  let row = encode(message, seq, '');
  if (row.bytes > budget) {
    // Prefer a small, labelled image hint over dropping a whole album along
    // with a large quoted transcript. Keep a share for the outer question.
    const image = message.attachments.find(a => a.description && !a.path && !a.quoted &&
      (a.kind === 'image' || a.kind.startsWith('image/')));
    const reduced: Message = { ...message, embedded: undefined, clipped: true, attachments: [] };
    if (image) {
      reduced.attachments.push({...image, description: boundedText(image.description!, Math.floor(budget/4))});
      if (encode(reduced,seq,'').bytes > budget * 0.8) reduced.attachments = [];
    }
    message = reduced;
    row = encode(message,seq,'');
  }
  const minimal = row.bytes > budget;
  if (minimal) row = encode(message, seq, '', true);
  if (row.bytes > budget) throw new BridgeError('CONTEXT_LIMIT', 'Gate trigger metadata exceeds the token budget.');
  let lo = 0, hi = Math.min(message.text.length, budget);
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    const text = message.text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
    const next = encode(message, seq, text, minimal);
    if (next.bytes > budget) hi = n - 1;
    else { row = next; lo = n; }
  }
  return row;
}

/** One ordered timeline per conversation. Only the final selector changes between batches. */
export class GateHistory {
  private nextExpiry = Infinity;
  readonly topics?: TopicInterest;
  cacheSessionId: string;
  compactSessionId: string;
  private readonly redacted = new WeakSet<Row>();
  readonly restored: number;
  private latestArrival = 0;
  private readonly overtaken = new WeakSet<Message>();
  constructor(private readonly mode: Timeline = 'interest', saved?: unknown,
      private readonly changed?: (timeline: GateHistory) => void) {
    const state = saved === undefined ? undefined : savedTimeline.parse(saved);
    if (mode === 'interest') this.topics = new TopicInterest(state?.topics);
    this.cacheSessionId = state?.session ?? randomUUID();
    this.compactSessionId = state?.compact ?? randomUUID();
    this.restored = state?.rows.length ?? 0;
    if (!state) return;
    if (state.mode !== mode) throw new Error('Unexpected timeline role');
    this.summary = state.summary;
    if (this.summary) {
      this.summary.text=redactCredentials(this.summary.text);
      if (this.summary.media) this.summary.media.fallback=redactCredentials(this.summary.media.fallback);
    }
    this.nextExpiry = this.summary?.media?.until ?? Infinity;
    // Restore only the already serialized model prefix. No triggers, pending
    // tasks, attachments with download URLs, or per-request evidence are replayed.
    const deadlines = new Map(state.media);
    for (const saved of state.rows) {
      // Older snapshots can contain unfiltered text. Preserve the serialized
      // prefix exactly unless a user-visible field needs redaction.
      let sanitized=false;
      const data=JSON.parse(saved,(key,value)=>{
        if (typeof value!=='string' || !['text','description','sender','senderName'].includes(key)) return value;
        const clean=redactCredentials(value);
        if (clean!==value) sanitized=true;
        return clean;
      });
      const json=sanitized ? JSON.stringify(data) : saved;
      const bytes = Buffer.byteLength(json) + 1;
      const wire = escapedBytes(json) + 1;
      if (this.wire + wire > frameBytes) throw new Error('Invalid timeline');
      if (typeof data?.text !== 'string') throw new Error('Invalid timeline');
      const self = data.isSelf ? { id: data.id as string, timestamp: data.timestamp as number } : undefined;
      const expires = !self && data.attachments?.length
        ? Math.min(Date.now() + mediaMaxAge, deadlines.get(this.seq) ?? (data.timestamp ?? 0) * 1000 + mediaMaxAge)
        : undefined;
      if (expires !== undefined) this.nextExpiry = Math.min(this.nextExpiry, expires);
      const row = { seq: ++this.seq, id:data.id as string, json, self, expires, bytes, wire };
      this.wire += row.wire;
      this.rows.push(row);
    }
  }

  snapshot() {
    this.expireMedia();
    const media = this.rows.flatMap((r, i) => r.expires === undefined ? [] : [[i,r.expires]]);
    return { version: 1, mode: this.mode, session: this.cacheSessionId, compact: this.compactSessionId,
      media: media.length ? media : undefined,
      summary: this.summary, topics: this.topics?.snapshot(), rows: this.rows.map(row => row.json) };
  }

  get nextMediaExpiry() { return this.nextExpiry; }

  expireMedia(now = Date.now()) {
    if (now < this.nextExpiry) return;
    if (this.summary?.media && this.summary.media.until <= now) {
      this.summary = { covered:this.summary.covered, text:this.summary.media.fallback };
    }
    this.nextExpiry = this.summary?.media?.until ?? Infinity;
    for (const row of this.rows) {
      if (row.expires === undefined) continue;
      if (row.expires > now) {
        this.nextExpiry = Math.min(this.nextExpiry, row.expires);
        continue;
      }
      // Expiry also applies to outstanding read views sharing this row.
      const data = JSON.parse(row.json);
      delete data.attachments;
      row.json = JSON.stringify(data);
      row.expires = undefined;
      row.bytes = Buffer.byteLength(row.json) + 1;
      row.wire = escapedBytes(row.json) + 1;
    }
    this.wire = this.rows.reduce((sum,r) => sum + r.wire,0);
    this.checkpoint = undefined;
    this.changed?.(this);
  }

  // Bootstrap a new analysis session from the already permitted group prefix.
  // The sessions share a read prefix and its media deadlines, never session IDs.
  seed(prefix:GateHistory) {
    if (this.mode!=='mention' || this.seq || prefix.mode!=='interest')return;
    this.rows=prefix.rows.slice();
    this.nextExpiry=prefix.nextExpiry;
    this.summary=prefix.summary && {...prefix.summary};
    this.seq=prefix.seq;
    this.wire=prefix.wire;
  }

  preceding(message:Message,limit:number) {
    this.expireMedia();
    const row=this.records.get(message);
    if(!row || !limit)return [];
    const end=row.seq-(this.rows[0]?.seq??Infinity);
    if(end<=0 || this.rows[end]!==row)return [];
    const recent = this.rows.slice(Math.max(0,end-limit),end);
    // A direct quote may be outside the ordinary recent window. Resolve it
    // strictly before this @ in the same group, never from a later arrival.
    if (this.mode === 'mention' && message.replyToId) {
      const id = shortId(message.replyToId, message.groupId);
      if (!recent.some(r => r.id === id)) {
        const linked = this.rows.find(r => r.seq < row.seq && r.id === id);
        if (linked) {
          if (recent.length >= limit) recent.shift();
          recent.unshift(linked);
        }
      }
    }
    return recent.map(r=>JSON.parse(r.json) as Message);
  }

  // Search only the prefix visible at this turn. Explicit reply links can
  // reach beyond a busy chat's recent window without parsing every message.
  priorReplies(message: Message, quoted?: string, reference?: string) {
    const row = this.records.get(message);
    if (!row) return [];
    const end = row.seq - (this.rows[0]?.seq ?? Infinity);
    if (this.rows[end] !== row) return [];
    const found = [];
    for (let i = end - 1; i >= 0; --i) {
      const self = this.rows[i]!.self;
      if (!self) continue;
      if (!found.length || self.id === quoted || self.id === reference) found.push(self);
      if (self.id === quoted || (!quoted && (!reference || self.id === reference))) break;
    }
    return found.reverse();
  }

  // A delayed reply must see the original turn, even after a newer request
  // has compacted the live history. Media expiry still applies to both.
  private followUpSession?: string;
  fork(triggers: Message[]) {
    const view = new GateHistory(this.mode, {
      version:1,mode:this.mode,session:this.followUpSession ??= randomUUID(),
      compact:randomUUID(),summary:this.summary,rows:[],
    });
    view.rows = this.rows.slice();
    view.nextExpiry = this.nextExpiry;
    view.wire = this.wire;
    view.seq = this.seq;
    for (const trigger of triggers) {
      view.records.set(trigger,this.records.get(trigger)!);
      if (this.overtaken.has(trigger)) view.overtaken.add(trigger);
    }
    return view;
  }

  // A pending mention only needs its isolated view if the admitted prefix
  // actually changed. Reuse the live session and its usage checkpoint otherwise.
  resume(view:GateHistory) {
    return this.seq === view.seq && this.rows.length === view.rows.length &&
      this.summary?.covered === view.summary?.covered && this.summary?.text === view.summary?.text &&
      this.rows.every((row,i)=>row === view.rows[i]) ? this : view;
  }

  // A delayed batch must not read an already-processed, later @ turn.
  admit(batch:Message[], arrival:number) {
    if(arrival<this.latestArrival)this.overtaken.add(batch[0]!);
    this.latestArrival=Math.max(this.latestArrival,arrival);
    // A private Main turn may wait for the rest of this same utterance.
    for(const m of batch) if (!this.records.has(m)) this.append(m);
  }

  private readonly records = new WeakMap<Message, Row>();
  contains(message:Message) { return this.records.has(message); }
  private rows: Row[] = [];
  private seq = 0;
  private wire = 0;
  private checkpoint?: Checkpoint;
  private summary?: GateSummary;
  private compactions = 0;
  private refined = 0;
  private clips = 0;
  private latest = 0;
  private lastInput?: number;
  private lastMessages = 0;
  private lastOmitted = 0;

  append(message: Message) {
    this.expireMedia();
    const row = encode(message, ++this.seq);
    if (row.expires !== undefined) this.nextExpiry = Math.min(this.nextExpiry,row.expires);
    this.records.set(message, row);
    this.rows.push(row);
    this.wire += row.wire;
    this.boundPending();
    this.changed?.(this);
  }

  // At most one contiguous raw suffix follows the digest. Even under admission
  // pressure retain an extractive summary; pending triggers still own their originals.
  private boundPending() {
    if (this.wire <= frameBytes) return;
    let n = 0, remaining = this.wire;
    while (n < this.rows.length - 1 && remaining > frameBytes/2) remaining -= this.rows[n++]!.wire;
    if (n) this.fold(n,4096);
  }

  private fold(n:number, maxBytes:number) {
    const retired = this.rows.splice(0,n);
    const result = digestHistory(this.summary,retired,maxBytes);
    this.summary = result.summary;
    this.checkpoint = undefined;
    this.compactions++;
    this.wire = this.rows.reduce((sum,row) => sum + row.wire,0);
    this.changed?.(this);
    return result;
  }

  withdraw(group:string,messageId:string) {
    const id=shortId(messageId,group);
    let found=false,changed=false;
    for (const row of this.rows) {
      if (row.id!==id && (!row.json.includes('"replyToId"') || JSON.parse(row.json).replyToId!==id)) continue;
      if (row.id===id) found=true;
      changed=true;
      this.redacted.add(row);
      row.json=JSON.stringify({id:row.id,text:'〔消息已撤回〕',clipped:true,withdrawn:true});
      row.self=undefined;
      row.expires=undefined;
      row.bytes=Buffer.byteLength(row.json)+1;
      row.wire=escapedBytes(row.json)+1;
    }
    // A compacted digest cannot reliably separate one speaker's contribution.
    if (!changed && !this.summary) return false;
    if (!found) this.summary=undefined;
    this.wire=this.rows.reduce((sum,row)=>sum+row.wire,0);
    this.checkpoint=undefined;
    this.cacheSessionId=randomUUID();
    this.compactSessionId=randomUUID();
    this.followUpSession=undefined;
    this.changed?.(this);
    return true;
  }

  // Resolve an attachment at its original arrival position. A priority @ may have
  // already seen the placeholder, so its measured prefix cannot be reused unchanged.
  refresh(message: Message) {
    this.expireMedia();
    const previous = this.records.get(message);
    if (!previous || this.redacted.has(previous)) return;
    const row = encode(message, previous.seq);
    if (row.expires !== undefined) this.nextExpiry = Math.min(this.nextExpiry,row.expires);
    if(row.json===previous.json)return;
    this.records.set(message, row);
    const index = previous.seq - (this.rows[0]?.seq ?? Infinity);
    if (this.rows[index] !== previous) return;
    this.rows[index] = row;
    this.wire += row.wire - previous.wire;
    if (this.checkpoint && row.seq <= this.checkpoint.last) this.checkpoint = undefined;
    this.boundPending();
    this.changed?.(this);
  }

  stats() {
    return {
      messages:this.lastMessages, omitted:this.lastOmitted, retained:this.rows.length, restored:this.restored, inputTokens:this.lastInput,
      compactions:this.compactions, summarized:this.summary?.covered ?? 0,
      refined:this.refined, clippedBatches:this.clips,
    };
  }

  prepare(system: string, kind: Trigger, triggers: Message[], limit: number, output: number, supplemental?:object, window?:HistoryWindow) {
    this.expireMedia();
    const selected = triggers.map(m => this.records.get(m)!);
    const start = selected[0]!.seq;
    const end = selected.at(-1)!.seq;
    const ids = triggers.map(m => shortId(m.id, m.groupId));
    const tail = '],' + JSON.stringify({kind,triggerIds:ids,...supplemental}).slice(1);
    const reserve = output + overhead + Buffer.byteLength(tail);
    const cold = limit - reserve - Buffer.byteLength(system);
    const wireLimit = frameBytes - escapedBytes(system) - escapedBytes(tail);
    if (cold <= 0) throw new BridgeError('CONTEXT_LIMIT', 'Gate instructions exceed the token budget.');
    const summaryBytes = Math.min(4096,Math.floor(cold/8));

    // An @ can overtake an older batch. A digest overlapping any trigger must
    // never be included in that request, or it could reveal later arrivals.
    const first = this.rows[0]?.seq ?? Infinity;
    const detached = start < first || this.overtaken.has(triggers[0]!);
    const stale = end < this.latest;
    this.latest = Math.max(this.latest,end);
    let rows = detached ? selected : this.rows.slice(0,end-first+1);
    let history = detached ? undefined : this.summary;
    const previous = this.checkpoint;
    const warm = !detached && previous && previous.first === first && previous.last <= end ? previous : undefined;
    let tokens = warm?.tokens ?? Buffer.byteLength(system + prefix(history));
    let wire = escapedBytes(prefix(history));
    for (const row of rows) {
      if (!warm || row.seq > warm.last) tokens += row.bytes;
      wire += row.wire;
    }

    let compaction: Compaction | undefined;
    let reusable = !detached && !stale;
    const pressure = tokens + reserve >= limit * threshold || wire >= wireLimit * threshold;
    if (pressure && !detached && start > first) {
      // Budget changed prefixes from UTF-8 bytes. Preserve a recent suffix plus
      // all triggers, including noncontiguous ones separated by direct requests.
      const target = Math.floor(cold/4);
      let size = 0, cut = rows.length;
      while (cut && size + rows[cut-1]!.bytes <= target) size += rows[--cut]!.bytes;
      const older = start-first;
      cut = Math.min(older, Math.max(cut,Math.ceil(older/2)));
      if (stale) {
        history = digestHistory(history,rows.slice(0,cut),summaryBytes).summary;
      } else {
        const {summary,source} = this.fold(cut,summaryBytes);
        history = summary;
        if (source) compaction = {
          source,
          refine: text => {
            // Keep the local digest on cancellation, bad output or a newer rotation.
            if (this.summary === summary && text.trim()) {
              summary.text = boundedText(redactCredentials(text.trim()),summaryBytes);
              this.refined++;
              this.changed?.(this);
            }
            return render();
          },
        };
      }
      rows = rows.slice(cut);
    }

    // After rotating, bound the entire new prefix without relying on a measurement
    // of the old one. Reserve enough JSON space for either summary representation.
    if (pressure || detached) {
      const summaryCost = history ? summaryBytes + 96 : 0;
      const available = Math.min(cold, Math.floor(wireLimit/2)) - summaryCost - 16;
      if (available <= 0) throw new BridgeError('CONTEXT_LIMIT', 'No room for gate triggers.');
      if (rows.reduce((n,row)=>n+row.bytes,0) > available) {
        const share = Math.floor(available / selected.length);
        rows = selected.map((row,i)=>row.bytes <= share ? row : fit(triggers[i]!,row.seq,share));
        reusable = false;
        this.clips++;
      }
    }
    let view = window && !detached ? historyWindow(rows,start,window,
      triggers.flatMap(m => [m.replyToId, m.quoteSourceId].flatMap(id => id ? [shortId(id,m.groupId)] : [])),
    ) : undefined;
    if (view) {
      // An extract must not turn an already bounded request into an overflow.
      const windowCost = Buffer.byteLength(prefix(history,view)) - Buffer.byteLength(prefix(history));
      const saved = rows.reduce((n,row) => n+row.bytes,0) -
        view.messages.reduce((n,json) => n+Buffer.byteLength(json)+1,0);
      if (saved <= windowCost + 64) view = undefined;
      else reusable = false; // A window measurement cannot price the full timeline.
    }
    const body = (view?.messages ?? rows.map(row => row.json)).join(',') + tail;
    function render() { return prefix(history,view) + body; }
    const record = (usage?: TokenUsage) => {
      const input = usage && usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      this.lastMessages = view?.messages.length ?? rows.length;
      this.lastOmitted = view?.omitted ?? 0;
      this.lastInput = input || undefined;
      if (reusable && input && end >= this.latest && this.rows[0] === rows[0] && this.summary === history) {
        this.checkpoint = { first:rows[0]!.seq,last:end,tokens:input };
      }
    };
    const past = rows.findIndex(row => row.seq === start) - (view?.omitted ?? 0);
    const historyLayout = past > 0 && limit >= 16384 ? {past, linked:view?.linked ?? 0} : undefined;
    return {system,content:render(),sourceIds:triggers.map(m=>m.id),record,compaction,historyLayout};
  }
}
