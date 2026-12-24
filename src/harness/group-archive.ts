import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseCommand, redactPrivateText } from './commands.js';
import type { Delivery, Message, Reply } from './contracts.js';
import { configureDatabase } from './sqlite.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const scoped = (...ids: string[]) => digest(JSON.stringify(ids));
const validHash = /^[a-f0-9]{64}$/;
export const isGroup = (id: string) => /^(?:qq|ob11):[^:]+:group:[^:]+$/.test(id);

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
  return redactPrivateText(text)
    .replace(/(?:data:[\w.+/-]+(?:;[\w=-]+)*;base64,|base64:\/\/)[^\s]+/gi, '〔附件已移除〕')
    .replace(/\[CQ:[^\]]*\]/gi, '〔附件已移除〕')
    .replace(/(?:https?:)?\/\/[^\s<>"']+/gi, url =>
      /[?&](?:rkey|auth_token|access_token|skey|token|signature|api_key)=/i.test(url) ? '〔附件地址已移除〕' : url)
    .replace(/\b(?:sk-[\w-]{12,}|(?:rkey|auth_token|access_token|skey|api_key|token)=[^\s&]+)/gi, '〔凭据已移除〕');
}

class RoomLog {
  readonly db: DatabaseSync;

  constructor(folder: string) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, 'messages.sqlite');
    if (!lstatSync(folder).isDirectory() || (existsSync(path) && !lstatSync(path).isFile()))
      throw new Error('Invalid message storage.');
    const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
    const db = this.db = new sqlite.DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      configureDatabase(db, 'NORMAL');
      db.exec('PRAGMA foreign_keys=ON');
      db.exec('CREATE TABLE IF NOT EXISTS messages (' +
        'seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sender TEXT, at INTEGER NOT NULL, ' +
        'body TEXT NOT NULL, mentioned INTEGER NOT NULL, clipped INTEGER NOT NULL, reply TEXT, reference TEXT);' +
        'CREATE INDEX IF NOT EXISTS message_time ON messages(at);' +
        'CREATE INDEX IF NOT EXISTS message_sender ON messages(sender,seq);' +
        'CREATE INDEX IF NOT EXISTS message_ref ON messages(reference) WHERE reference IS NOT NULL;' +
        'CREATE TABLE IF NOT EXISTS media (' +
        'message TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, position INTEGER NOT NULL, ' +
        'kind TEXT NOT NULL, id TEXT NOT NULL, sha256 TEXT, quoted INTEGER NOT NULL, PRIMARY KEY(message,position));' +
        'CREATE INDEX IF NOT EXISTS media_digest ON media(sha256) WHERE sha256 IS NOT NULL;');
    } catch (error) {
      db.close();
      throw error;
    }
  }

  append(entry: Entry) {
    const db = this.db;
    const id = scoped(entry.group, entry.id);
    let reply = entry.reply ? scoped(entry.group, entry.reply) : null;
    if (!reply && entry.parent && validHash.test(entry.parent)) {
      const matches = db.prepare('SELECT id FROM messages WHERE reference=? LIMIT 2').all(entry.parent);
      if (matches.length === 1) reply = String(matches[0]!.id);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = db.prepare('INSERT INTO messages(id,sender,at,body,mentioned,clipped,reply,reference) ' +
        'VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(
        id, entry.sender, entry.at, body(entry.text), Number(!!entry.mentioned), Number(!!entry.clipped),
        reply, entry.reference && validHash.test(entry.reference) ? entry.reference : null,
      ).changes;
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

  page({before, limit = 40, query = ''}: ArchiveQuery) {
    const rows = this.db.prepare('SELECT seq,id,sender,at,substr(body,1,4096) AS text,mentioned,' +
      '(clipped OR length(body)>4096) AS clipped,reply FROM messages WHERE seq<? ' +
      (query ? 'AND instr(lower(body),lower(?))>0 ' : '') + 'ORDER BY seq DESC LIMIT ?')
      .all(before ?? Number.MAX_SAFE_INTEGER, ...(query ? [query] : []), limit + 1);
    const files = this.db.prepare('SELECT kind,id,sha256,quoted FROM media WHERE message=? ORDER BY position');
    const items = rows.slice(0,limit).map(row => ({
      seq: Number(row.seq), id: String(row.id), at: Number(row.at), text: String(row.text),
      sender: row.sender ? '#' + Buffer.from(String(row.sender),'hex').toString('base64url').slice(0,12) : null,
      reply: row.reply, mentioned: !!row.mentioned, clipped: !!row.clipped, media: files.all(row.id!),
    }));
    return { items, before: rows.length > limit ? items.at(-1)?.seq : undefined };
  }
}

// The archive never feeds a received event back into the live chat pipeline.
export class GroupArchive {
  private readonly rooms = new Map<string, RoomLog>();
  private warned = false;

  constructor(private readonly root: string, private readonly allowed: (group: string) => boolean,
    private readonly warn: () => void) {}

  private room(group: string) {
    const existing = this.rooms.get(group);
    if (existing) this.rooms.delete(group);
    const room = existing ?? new RoomLog(join(this.root,'groups',digest(group)));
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

  receive(m: Message, refs?: {current?: string; parent?: string}, audioCount = 0) {
    if (m.isSelf || !isGroup(m.groupId) || parseCommand(m)) return true;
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
      else if (segment.type === 'image' || segment.type === 'voice') media.push({
        kind:segment.type === 'voice' ? 'audio' : 'image', id:String(i), sha256:createHash('sha256').update(segment.data).digest('hex'),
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
