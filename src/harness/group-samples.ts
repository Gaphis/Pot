import { containsCredentials } from '../shared/sensitive-text.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readsProfile } from './profile-read.js';

export type Sample = { seq:number; at:number; sender:string; text:string };
const pageSize=64;
const batchSize=32;
const positions=z.array(z.int().positive()).max(batchSize-1);
const projection=
  'SELECT seq,at,sender,CASE WHEN sender IS NOT NULL AND at>=? AND clipped=0 AND reply IS NULL '+
  'AND length(body) BETWEEN 1 AND 180 AND NOT EXISTS '+
  '(SELECT 1 FROM archive_receipts r WHERE r.id=m.id AND r.withdrawn=1) THEN body END AS text FROM messages m ';

function diverse(samples:Sample[]) {
  return samples.length>=2 && samples.some(s=>s.sender!==samples[0]!.sender) &&
    samples.some(s=>s.text!==samples[0]!.text);
}

// The committed cursor belongs to GroupProfile. This checkpoint is only for
// pages that cannot support a shared note. Keep positions, never another copy
// of the conversation. Re-read them on every attempt to honor withdrawals.
export class GroupSamples {
  constructor(private readonly db:DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS group_scan (singleton INTEGER PRIMARY KEY CHECK(singleton=1), '+
      'base INTEGER NOT NULL, through INTEGER NOT NULL, pending TEXT NOT NULL)');
  }

  next(cursor:number,cutoff:number,unsafe:RegExp) {
    const checkpoint=this.db.prepare('SELECT through,pending FROM group_scan WHERE base=?').get(cursor);
    const through=Number(checkpoint?.through ?? cursor);
    const ids=checkpoint ? positions.parse(JSON.parse(String(checkpoint.pending))) : [];
    const page=this.db.prepare(projection+'WHERE seq>? ORDER BY seq LIMIT ?').all(cutoff,through,pageSize+1);
    if (!page.length) return;
    const retained=ids.length ? this.db.prepare(projection+'WHERE seq IN ('+ids.map(()=>'?').join(',')+
      ') AND seq>? AND seq<=? ORDER BY seq').all(cutoff,...ids,cursor,through) : [];
    const more=page.length>pageSize;
    if (more) page.pop();

    const samples:Sample[]=[];
    for (const row of [...retained,...page]) {
      if (typeof row.text!=='string') continue;
      const text=row.text.trim();
      if (!text || text.length>180 || readsProfile(text) || unsafe.test(text) || containsCredentials(text) || text.includes('〔凭据已移除〕') ||
          /^[/／〔]|(?:记住|忘记我|更新画像)/u.test(text)) continue;
      samples.push({seq:Number(row.seq),at:Number(row.at),sender:String(row.sender),text});
      if (samples.length<batchSize) continue;
      if (diverse(samples)) return {samples,more:more || row!==page.at(-1)};
      // A long monologue or a repeated line cannot be group consensus.
      // Retain a bounded overlap until independent evidence arrives.
      samples.shift();
    }
    if (diverse(samples)) return {samples,more};
    // Short tails are cheap to reread. Avoid a write for every single speaker.
    if (page.length===pageSize) {
      this.db.prepare('INSERT OR REPLACE INTO group_scan VALUES(1,?,?,?)')
        .run(cursor,Number(page.at(-1)!.seq),JSON.stringify(samples.map(s=>s.seq)));
    }
    return more ? 'continue' as const : undefined;
  }
}
