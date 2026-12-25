import type { DatabaseSync } from 'node:sqlite';

export interface DueProfile {
  key: string;
  priority: number;
  time: number;
}

// Rebuild this projection from the authoritative member records on open.
// TEMP tables share SQLite rollback with the main database and need no
// migration of existing profile files. No evidence or chat text is copied.
export class ProfileSchedule {
  private readonly upsert;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TEMP TABLE profile_queue(
      key TEXT PRIMARY KEY, summary TEXT NOT NULL, due INTEGER, repair INTEGER,
      manual INTEGER, hint INTEGER, periodic INTEGER, served INTEGER,
      actor TEXT, lo INTEGER, hi INTEGER, available_until INTEGER NOT NULL
    );
    CREATE INDEX temp.profile_due ON profile_queue(due) WHERE due IS NOT NULL;
    CREATE INDEX temp.profile_repair ON profile_queue(repair) WHERE repair IS NOT NULL;
    CREATE INDEX temp.profile_admin ON profile_queue(actor) WHERE actor IS NOT NULL;`);
    this.upsert = db.prepare('INSERT OR REPLACE INTO profile_queue VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  }

  save(row: {
    key: string; summary: string; due?: number; repair?: number;
    manual?: number; hint?: number; periodic: number; served?: number;
    actor?: string; lo: number; hi: number; availableUntil: number;
  }) {
    this.upsert.run(row.key, row.summary, row.due ?? null, row.repair ?? null,
      row.manual ?? null, row.hint ?? null, row.periodic, row.served ?? 0,
      row.actor ?? null, row.lo, row.hi, row.availableUntil);
  }

  remove(key: string) {
    this.db.prepare('DELETE FROM profile_queue WHERE key=?').run(key);
  }

  hasMemory(key: string, now: number) {
    return !!this.db.prepare('SELECT 1 FROM profile_queue WHERE key=? AND available_until>?').get(key,now);
  }

  summaries() {
    return this.db.prepare('SELECT summary FROM profile_queue').all();
  }

  maintenance(now: number) {
    return this.db.prepare(`SELECT key FROM profile_queue WHERE repair<=?
      UNION SELECT key FROM profile_queue q WHERE actor IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM actors a WHERE a.key=q.actor AND a.role IN ('admin','owner'))`).all(now);
  }

  due(now: number, allowModel: boolean) {
    const localOnly = allowModel ? '' : `AND NOT EXISTS (
      SELECT 1 FROM events WHERE member=q.key AND seq BETWEEN q.lo AND q.hi AND body<>''
    )`;
    return this.db.prepare(`SELECT key,
      CASE WHEN manual<=? THEN 0 WHEN hint<=? THEN 1 ELSE 2 END priority,
      max(served, CASE WHEN manual<=? THEN manual WHEN hint<=? THEN hint ELSE periodic END) time
      FROM profile_queue q WHERE due<=? ${localOnly}
      ORDER BY priority, time, rowid LIMIT 1`).get(now, now, now, now, now) as unknown as DueProfile | undefined;
  }
}
