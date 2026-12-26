import { isGroup } from '../shared/channel.js';
import { searchHistory, type HistoryRequest } from './history-search.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseCommand, redactPrivateText } from './commands.js';
import type { Delivery, Message, Reply } from './contracts.js';
import { BridgeError } from '../shared/errors.js';
import { mediaMaxAge } from '../shared/media.js';
import { openDatabase, openReadOnly } from './sqlite.js';
import { GroupProfile, type GroupWork, type parseGroupNotes } from './group-profile.js';
import { boundedText } from './gate-summary.js';
import { redactCredentials } from '../shared/sensitive-text.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const scoped = (...ids: string[]) => digest(JSON.stringify(ids));
const validHash = /^[a-f0-9]{64}$/;
export { isGroup } from '../shared/channel.js';

export interface ArchivedQuote {
  text: string;
  self: boolean;
  sameSender: boolean;
  clipped: boolean;
  media: string[];
  images: (string | undefined)[];
}

interface Media {
  kind: string;
  id: string;
  sha256?: string;
  quoted?: true;
}

interface Entry {
  group: string;
  id: string;
  sender: string | null;
  at: number;
  text: string;
  mentioned?: boolean;
  clipped?: boolean;
  reply?: string;
  reference?: string;
  parent?: string;
  media: Media[];
}

export interface ArchiveQuery {
  before?: number;
  limit?: number;
  query?: string;
}

function kind(type: string) {
  const base = type.toLowerCase().split('/')[0];
  if (base === 'voice' || base === 'record') return 'audio';
  return base && ['image', 'audio', 'video', 'face', 'forward', 'sticker'].includes(base) ? base : 'file';
}

// Copy only the outer text. Never serialize an adapter event, model caption,
// embedded transcript, signed attachment URL, file path or transport payload.
function body(text: string) {
  return redactCredentials(redactPrivateText(text)
    .replace(/(?:data:[\w.+/-]+(?:;[\w=-]+)*;base64,|base64:\/\/)[^\s]+/gi, '〔附件已移除〕')
    .replace(/\[CQ:[^\]]*\]/gi, '〔附件已移除〕')
    .replace(/(?:https?:)?\/\/[^\s<>"']+/gi, url =>
      /[?&](?:rkey|auth_token|access_token|skey|token|signature|api_key|app_secret|client_secret)=/i.test(url)
        ? '〔附件地址已移除〕' : url));
}

class RoomLog {
  readonly db: DatabaseSync;

  private notes?: GroupProfile;
  get profile() { return this.notes ??= new GroupProfile(this.db, this.folder); }
  refreshMarkdown(cutoff: number) {
    if (this.notes || existsSync(join(this.folder,'group.md'))) this.profile.read(cutoff);
  }

  constructor(private readonly folder: string, private readonly retentionDays: number,
      private readonly pruned?:()=>void) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, 'messages.sqlite');
    if (!lstatSync(folder).isDirectory() || (existsSync(path) && !lstatSync(path).isFile()))
      throw new Error('Invalid message storage.');
    const db = this.db = openDatabase(path, 'NORMAL');
    try {
      db.exec('PRAGMA foreign_keys=ON');
      db.exec('CREATE TABLE IF NOT EXISTS messages (' +
        'seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sender TEXT, at INTEGER NOT NULL, ' +
        'body TEXT NOT NULL, mentioned INTEGER NOT NULL, clipped INTEGER NOT NULL, reply TEXT, reference TEXT);' +
        'CREATE INDEX IF NOT EXISTS message_time ON messages(at);' +
        'CREATE INDEX IF NOT EXISTS message_actor_time ON messages(sender,at,seq);' +
        'CREATE INDEX IF NOT EXISTS message_sender ON messages(sender,seq);' +
        'CREATE INDEX IF NOT EXISTS message_ref ON messages(reference) WHERE reference IS NOT NULL;' +
        'CREATE TABLE IF NOT EXISTS media (' +
        'message TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, position INTEGER NOT NULL, ' +
        'kind TEXT NOT NULL, id TEXT NOT NULL, sha256 TEXT, quoted INTEGER NOT NULL, PRIMARY KEY(message,position));' +
        'CREATE INDEX IF NOT EXISTS media_digest ON media(sha256) WHERE sha256 IS NOT NULL;');
      // Keep a durable sequence high-water mark across empty databases.
      // Deleted content leaves only a scoped digest for the replay window.
      db.exec(`CREATE TABLE IF NOT EXISTS archive_cursor (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), high INTEGER NOT NULL);
        INSERT OR IGNORE INTO archive_cursor SELECT 1, coalesce(max(seq),0) FROM messages;
        CREATE TABLE IF NOT EXISTS archive_receipts (
          id TEXT PRIMARY KEY, withdrawn INTEGER NOT NULL, expires INTEGER);
        CREATE INDEX IF NOT EXISTS receipts_expiry ON archive_receipts(expires);
        CREATE TRIGGER IF NOT EXISTS archive_deleted AFTER DELETE ON messages BEGIN
          INSERT INTO archive_receipts VALUES(OLD.id,0,unixepoch()+604800)
          ON CONFLICT(id) DO UPDATE SET expires=excluded.expires;
        END;`);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // Only the background sweep deletes rows. Queries apply the same cutoff
  // immediately, including during an ongoing multi-batch sweep.
  prune(cutoff:number) {
    const receipts=this.db.prepare('DELETE FROM archive_receipts WHERE id IN '+
      '(SELECT id FROM archive_receipts WHERE expires<=unixepoch() LIMIT 256)').run();
    if (!this.retentionDays) return receipts.changes===256;
    const count = this.db.prepare('DELETE FROM messages WHERE seq IN ' +
      '(SELECT seq FROM messages WHERE at < ? ORDER BY at LIMIT 256)').run(cutoff).changes;
    if (count) {
      this.pruned?.();
      this.refreshMarkdown(cutoff);
    }
    return count === 256 || receipts.changes===256;
  }

  get high() {
    return Number(this.db.prepare('SELECT high FROM archive_cursor WHERE singleton=1').get()!.high);
  }

  withdraw(id:string) {
    this.db.prepare('INSERT OR REPLACE INTO archive_receipts VALUES(?,1,'+
      'CASE WHEN EXISTS(SELECT 1 FROM messages WHERE id=?) THEN NULL ELSE unixepoch()+604800 END)').run(id,id);
    this.refreshMarkdown(0);
  }

  cutoff() {
    return this.retentionDays ? Date.now()-this.retentionDays*86400000 : 0;
  }

  append(entry: Entry) {
    const db = this.db;
    const cutoff=this.cutoff();
    if (entry.at < cutoff) return false;
    const id = scoped(entry.group, entry.id);
    const receipt=db.prepare('SELECT expires<=unixepoch() AS expired FROM archive_receipts WHERE id=?').get(id);
    if (receipt && !receipt.expired) return false;
    const clean = body(entry.text);
    const text = Buffer.byteLength(clean) <= 16384 ? clean : boundedText(clean, 16384);
    let reply = entry.reply ? scoped(entry.group, entry.reply) : null;
    if (!reply && entry.parent && validHash.test(entry.parent)) {
      const matches = db.prepare('SELECT id FROM messages WHERE reference=? AND at>=? LIMIT 2').all(entry.parent,cutoff);
      if (matches.length === 1) reply = String(matches[0]!.id);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      // A replay after the receipt window may reuse the ID. Retire only its own
      // stale marker in the same transaction, leaving bulk cleanup to maintenance.
      if (receipt) db.prepare('DELETE FROM archive_receipts WHERE id=? AND expires<=unixepoch()').run(id);
      const inserted = db.prepare('INSERT INTO messages(seq,id,sender,at,body,mentioned,clipped,reply,reference) ' +
        'VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(
        this.high+1,id, entry.sender, entry.at, text, Number(!!entry.mentioned), Number(!!entry.clipped || text !== clean),
        reply, entry.reference && validHash.test(entry.reference) ? entry.reference : null,
      ).changes;
      if (inserted) db.exec('UPDATE archive_cursor SET high=high+1 WHERE singleton=1');
      if (inserted && entry.media.length) {
        const add = db.prepare('INSERT INTO media(message,position,kind,id,sha256,quoted) VALUES(?,?,?,?,?,?)');
        entry.media.forEach((m,i) => add.run(id, i, kind(m.kind), scoped(id, m.id), m.sha256 ?? null, Number(!!m.quoted)));
      }
      db.exec('COMMIT');
      return !!inserted;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  quote(id: string, sender: string, reference?: string): ArchivedQuote | undefined {
    const cutoff = this.cutoff();
    let parent: string;
    if (reference) {
      // Commands are deliberately absent from messages. Resolve only their explicit QQ link.
      if (!validHash.test(reference)) return;
      const rows = this.db.prepare('SELECT id FROM messages WHERE reference=? AND at>=? LIMIT 2').all(reference,cutoff);
      if (rows.length !== 1) return;
      parent = String(rows[0]!.id);
    } else {
      const link = this.db.prepare('SELECT p.id FROM messages c JOIN messages p ON p.id=c.reply ' +
        'WHERE c.id=? AND c.at>=? AND p.seq<c.seq').get(id, cutoff);
      if (!link) return;
      parent = String(link.id);
    }
    const row = this.db.prepare('SELECT sender,at,substr(body,1,1024) AS text,clipped FROM messages ' +
      'WHERE id=? AND at>=? AND NOT EXISTS (SELECT 1 FROM archive_receipts WHERE id IN (?,?) AND withdrawn=1)')
      .get(parent, cutoff, id, parent);
    if (!row) return;
    const files = this.db.prepare('SELECT kind,sha256 FROM media WHERE message=? AND quoted=0 ORDER BY position LIMIT 32')
      .all(parent);
    const text = boundedText(redactCredentials(String(row.text)), 768);
    return {
      text, self: row.sender === null, sameSender: row.sender === sender,
      clipped: !!row.clipped || text !== row.text, media: files.map(f => String(f.kind)),
      images: files.filter(f => f.kind === 'image').map(f =>
        Number(row.at) > Date.now() - mediaMaxAge && validHash.test(String(f.sha256)) ? String(f.sha256) : undefined),
    };
  }

  page({before = Number.MAX_SAFE_INTEGER, limit = 40, query = ''}: ArchiveQuery) {
    const cutoff = this.cutoff();
    // Limit substring searches even when no row matches. The cursor can
    // advance past an empty page without skipping the next candidate.
    const boundary = query && this.db.prepare(
      'SELECT seq FROM messages WHERE seq<? AND at>=? ORDER BY seq DESC LIMIT 1 OFFSET 512',
    ).get(before,cutoff);
    const floor = boundary ? Number(boundary.seq) : 0;
    const rows = this.db.prepare('SELECT seq,id,sender,at,substr(body,1,4096) AS text,mentioned,' +
      'EXISTS(SELECT 1 FROM archive_receipts r WHERE r.id=messages.id AND r.withdrawn=1) AS withdrawn,'+
      '(clipped OR length(body)>4096) AS clipped,reply FROM messages WHERE seq<? AND seq>? AND at>=? ' +
      (query ? 'AND instr(lower(body),lower(?))>0 ' : '') + 'ORDER BY seq DESC LIMIT ?')
      .all(before, floor, cutoff, ...(query ? [query] : []), limit + 1);
    const page = rows.slice(0,limit);
    const files = page.length ? this.db.prepare(
      'SELECT message,kind,id,sha256,quoted FROM media WHERE message IN (' +
      page.map(() => '?').join(',') + ') ORDER BY message,position',
    ).all(...page.map(r => r.id!)) : [];
    const media = new Map<string, typeof files>();
    for (const {message,...file} of files) {
      const key = String(message);
      const list = media.get(key) ?? [];
      list.push(file);
      media.set(key,list);
    }
    const items = page.map(row => ({
      seq: Number(row.seq), id: String(row.id), at: Number(row.at), text: redactCredentials(String(row.text)),
      sender: row.sender ? '#' + Buffer.from(String(row.sender),'hex').toString('base64url').slice(0,12) : null,
      withdrawn:!!row.withdrawn, reply: row.reply, mentioned: !!row.mentioned, clipped: !!row.clipped, media: media.get(String(row.id)) ?? [],
    }));
    return { items, through:this.high, before: rows.length > limit ? items.at(-1)?.seq : floor ? floor + 1 : undefined };
  }
}

// The archive never feeds a received event back into the live chat pipeline.
export class GroupArchive {
  private readonly rooms = new Map<string, RoomLog>();
  private warned = false;
  private readonly searches = new Map<string, Set<AbortController>>();

  private invalidate(group?:string) {
    this.invalidateKey(group && digest(group));
  }

  private invalidateKey(key?:string) {
    for (const [id,controllers] of this.searches)
      if (!key || key===digest(id)) for (const controller of controllers) controller.abort();
  }

  async withHistory<T>(requester:Message, firstId:string, request:HistoryRequest, parent:AbortSignal,
      consume:(result:Awaited<ReturnType<typeof searchHistory>>, signal:AbortSignal)=>Promise<T>) {
    const group=requester.groupId;
    const controller=new AbortController();
    const signal=AbortSignal.any([parent,controller.signal]);
    const current=()=>{
      signal.throwIfAborted();
      if (!isGroup(group) || !this.allowed(group)) throw new BridgeError('QQ_DENIED','Archive unavailable.');
      const room=this.room(group);
      const cutoff=room.cutoff();
      signal.throwIfAborted();
      return {db:room.db,cutoff};
    };
    current(); // Verify read permission before registering the search.
    const jobs=this.searches.get(group) ?? new Set<AbortController>();
    this.searches.set(group,jobs);
    jobs.add(controller);
    try {
      const results=await searchHistory(current,requester,firstId,request,signal);
      current();
      const answer=await consume(results,signal);
      current();
      return answer;
    } finally {
      jobs.delete(controller);
      if (!jobs.size) this.searches.delete(group);
    }
  }

  constructor(private readonly root: string, private readonly allowed: (group: string) => boolean,
    private readonly warn: () => void, private retentionDays = 0) {}

  private maintenance?:NodeJS.Timeout;
  private revision=0;

  // Retention applies even to closed rooms. Only messages.sqlite is touched;
  // adjacent member profiles and live model histories have separate lifetimes.
  maintain(days=this.retentionDays) {
    this.stopMaintenance();
    if (days!==this.retentionDays) {
      this.invalidate();
      this.close();
      this.retentionDays=days;
    }
    const revision=this.revision;
    const run=async()=>{
      await this.prune(revision);
      if (revision===this.revision) this.maintenance=setTimeout(run,3600000).unref();
    };
    return run();
  }

  stopMaintenance() {
    this.revision++;
    clearTimeout(this.maintenance);
  }

  private async prune(revision:number) {
    const base=join(this.root,'groups');
    const cutoff=Date.now()-this.retentionDays*86400000;
    try {
      if (!lstatSync(base,{throwIfNoEntry:false})?.isDirectory()) return;
      for (const entry of await readdir(base,{withFileTypes:true})) {
        if (!entry.isDirectory() || !validHash.test(entry.name)) continue;
        const folder=join(base,entry.name);
        try {
          let more;
          do {
            await yieldTurn();
            if (revision!==this.revision) return;
            if (!lstatSync(join(folder,'messages.sqlite'),{throwIfNoEntry:false})?.isFile()) break;
            const room=new RoomLog(folder,this.retentionDays,()=>this.invalidateKey(entry.name));
            try { more=room.prune(cutoff); } finally { room.db.close(); }
          } while (more);
        } catch { this.failure(); }
      }
    } catch { this.failure(); }
  }

  withdraw(group:string,messageId:string) {
    if (!isGroup(group) || !this.allowed(group)) return;
    this.invalidate(group);
    try { this.room(group).withdraw(scoped(group,messageId)); }
    catch { this.failure(); }
  }

  boundary(group:string) {
    if (!isGroup(group) || !this.allowed(group)) throw new Error('Group unavailable.');
    return this.room(group).high;
  }

  async clear(group:string,through?:number) {
    if (!isGroup(group) || !this.allowed(group)) throw new Error('Group unavailable.');
    const room=this.room(group);
    const last=through ?? room.high;
    if (!Number.isSafeInteger(last) || last<0 || last>room.high) throw new Error('Invalid archive boundary.');
    await this.deleteThrough(digest(group),last,()=>{
      if (!this.allowed(group)) throw new Error('Group unavailable.');
      return this.room(group);
    });
  }

  private async deleteThrough(key:string,last:number,access:()=>RoomLog) {
    // Delete oldest first, never include arrivals after confirmation.
    for (;;) {
      const room=access();
      const removed=room.db.prepare('DELETE FROM messages WHERE seq IN '+
        '(SELECT seq FROM messages WHERE seq<=? ORDER BY seq LIMIT 256)').run(last);
      if (removed.changes) {
        this.invalidateKey(key);
        room.refreshMarkdown(0);
      }
      if (removed.changes!==256 ||
          !room.db.prepare('SELECT 1 FROM messages WHERE seq<=? LIMIT 1').get(last)) return;
      await yieldTurn();
    }
  }

  private storedFolder(key:string) {
    if (!validHash.test(key)) return;
    const base=join(this.root,'groups');
    const folder=join(base,key);
    if (lstatSync(base,{throwIfNoEntry:false})?.isDirectory() &&
        lstatSync(folder,{throwIfNoEntry:false})?.isDirectory() &&
        lstatSync(join(folder,'messages.sqlite'),{throwIfNoEntry:false})?.isFile()) return folder;
  }

  // Only expose an opaque room key and deletion boundary, never the
  // account, member directory, profile or messages of a disconnected group.
  async retained() {
    const base=join(this.root,'groups');
    const entries:{group:string;through:number}[]=[];
    if (!lstatSync(base,{throwIfNoEntry:false})?.isDirectory()) return entries;
    for (const key of await readdir(base)) {
      await yieldTurn();
      try {
        const folder=this.storedFolder(key);
        if (!folder) continue;
        const db=openReadOnly(join(folder,'messages.sqlite'));
        try {
          const last=db.prepare('SELECT max(seq) AS last FROM messages').get()?.last;
          if (last) entries.push({group:key,through:Number(last)});
        } finally {db.close();}
      } catch { this.failure(); }
    }
    return entries;
  }

  async clearRetained(key:string,through:number,allowed:()=>boolean) {
    const folder=this.storedFolder(key);
    if (!folder || !allowed()) throw new Error('Retained archive unavailable.');
    const room=new RoomLog(folder,this.retentionDays);
    try {
      if (!Number.isSafeInteger(through) || through<=0 || through>room.high)
        throw new Error('Invalid archive boundary.');
      await this.deleteThrough(key,through,()=>{
        if (!allowed()) throw new Error('Archive permissions changed.');
        return room;
      });
    } finally {room.db.close();}
  }

  private room(group: string) {
    const existing = this.rooms.get(group);
    if (existing) this.rooms.delete(group);
    const room = existing ?? new RoomLog(join(this.root,'groups',digest(group)),this.retentionDays,()=>this.invalidate(group));
    this.rooms.set(group,room);
    if (this.rooms.size > 32) this.close(this.rooms.keys().next().value!);
    return room;
  }

  private write(entry: Entry) {
    if (!isGroup(entry.group) || !this.allowed(entry.group)) return true;
    try {
      const inserted = this.room(entry.group).append(entry);
      this.warned = false;
      return inserted;
    } catch {
      this.failure();
      return true; // Storage errors must not stop delivery.
    }
  }

  private failure() {
    if (!this.warned) this.warn();
    this.warned = true;
  }

  recalled(group:string,id:string) {
    if (!isGroup(group) || !this.allowed(group)) return false;
    try {
      return !!this.room(group).db.prepare(
        'SELECT 1 FROM archive_receipts WHERE id=? AND withdrawn=1 AND (expires IS NULL OR expires>unixepoch())',
      ).get(scoped(group,id));
    } catch { this.failure(); return true; }
  }

  groupProfile(group:string) {
    if (!isGroup(group) || !this.allowed(group)) return;
    try {
      const room = this.room(group);
      return room.profile.read(room.cutoff());
    } catch { this.failure(); return; }
  }

  prepareGroup(group:string) {
    if (!isGroup(group) || !this.allowed(group)) return;
    try {
      const room = this.room(group);
      return room.profile.prepare(room.cutoff());
    } catch { this.failure(); return; }
  }

  commitGroup(group:string, work:GroupWork, items:ReturnType<typeof parseGroupNotes>) {
    if (!isGroup(group) || !this.allowed(group)) return;
    try {
      const room = this.room(group);
      return room.profile.commit(work, items, room.cutoff());
    } catch { this.failure(); }
  }

  quote(m: Message, reference?: string) {
    const group = m.groupId;
    if (!isGroup(group) || !this.allowed(group) || (!m.replyToId && !m.unresolvedQuote && !reference)) return;
    try { return this.room(group).quote(scoped(group,m.id), scoped(group,m.userId), reference); }
    catch { this.failure(); return; }
  }

  references(group: string, id: string, original: string) {
    if (!isGroup(group) || !this.allowed(group)) return false;
    try {
      return !!this.room(group).db.prepare('SELECT 1 FROM messages WHERE id=? AND reply=?')
        .get(scoped(group,id),scoped(group,original));
    } catch { this.failure(); return true; }
  }

  receive(m: Message, refs?: {current?: string; parent?: string}, audioCount = 0) {
    if (m.isSelf || !isGroup(m.groupId)) return true;
    if (parseCommand(m)) return !this.recalled(m.groupId,m.id);
    const media: Media[] = (m.attachments ?? []).map(a => ({id:a.id, kind:a.kind, quoted:a.quoted}));
    for (let i = 0; i < audioCount; i++) media.push({id:'audio-'+i, kind:'audio'});
    if (m.embedded?.some(e => e.kind === 'forward')) media.push({id:'forward', kind:'forward'});
    return this.write({
      group:m.groupId, id:m.id, sender:scoped(m.groupId,m.userId), at:m.timestamp ?? Date.now(),
      text:m.text, mentioned:m.mentionedBot, clipped:m.clipped, reply:m.replyToId,
      reference:refs?.current, parent:refs?.parent, media,
    });
  }

  sent(reply: Reply, receipt: Delivery | void) {
    if (!isGroup(reply.groupId) || !this.allowed(reply.groupId)) return receipt;
    const confirmed = receipt ?? {id:'sent-'+randomUUID()};
    const media: Media[] = [];
    const text: string[] = [];
    for (const [i, segment] of reply.segments.entries()) {
      if (segment.type === 'text') text.push(segment.text);
      else if (segment.type === 'image' || segment.type === 'voice' || segment.type==='document') media.push({
        kind:segment.type === 'voice' ? 'audio' : segment.type==='document' ? 'file' : 'image',
        id:String(i), sha256:createHash('sha256').update(segment.data).digest('hex'),
      });
      else media.push({kind:segment.asset.kind, id:segment.asset.id});
    }
    this.write({
      group:reply.groupId, id:confirmed.id, at:Date.now(), sender:null, text:text.join('\n'),
      reply:reply.replyToId, reference:confirmed.reference, media,
    });
    return confirmed;
  }

  image(m: Message, asset: string, sha256: string) {
    if (!isGroup(m.groupId) || !this.allowed(m.groupId) || !validHash.test(sha256)) return;
    const id = scoped(m.groupId,m.id);
    try {
      this.room(m.groupId).db.prepare('UPDATE media SET sha256=? WHERE message=? AND id=? AND sha256 IS NULL')
        .run(sha256,id,scoped(id,asset));
    } catch { this.failure(); }
  }

  page(group: string, query: ArchiveQuery = {}) {
    if (!isGroup(group) || !this.allowed(group)) throw new Error('Group unavailable.');
    return this.room(group).page(query);
  }

  close(group?: string) {
    if (group === undefined) {
      for (const id of this.rooms.keys()) this.close(id);
      return;
    }
    this.rooms.get(group)?.db.close();
    this.rooms.delete(group);
  }
}
