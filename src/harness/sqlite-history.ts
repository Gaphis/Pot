import type { DatabaseSync } from 'node:sqlite';
import type { HistoryReader,HistoryRow } from './history-search.js';

// Each reader covers one authorized room and one retention cutoff.
export function sqliteHistory(db:DatabaseSync,cutoff:number):HistoryReader {
  return {
    cutoff,
    anchor(id) {
      const row=db.prepare('SELECT seq,model_hidden FROM messages WHERE id=? AND at>=?').get(id,cutoff);
      return row && {seq:Number(row.seq),hidden:!!row.model_hidden};
    },
    quotedSender(id,sender,until) {
      const row=db.prepare('SELECT p.sender FROM model_messages c JOIN model_messages p ON c.reply=p.id '+
        'WHERE c.id=? AND c.sender=? AND c.seq>=? AND p.seq<? AND c.at>=? AND p.at>=?')
        .get(id,sender,until,until,cutoff,cutoff);
      return row?.sender as string|null|undefined;
    },
    senderByPrefix(prefix) {
      const rows=db.prepare('SELECT DISTINCT sender FROM model_messages WHERE sender>=? AND sender<? LIMIT 2')
        .all(prefix,prefix+'g');
      return rows.length===1 ? String(rows[0]!.sender) : undefined;
    },
    media(id) {
      return db.prepare('SELECT kind FROM media WHERE message=? AND quoted=0 ORDER BY position LIMIT 8')
        .all(id).map(f=>String(f.kind));
    },
    exact(sender,start,end,until,limit) {
      return db.prepare('SELECT seq,id,at,sender,body,clipped FROM model_messages WHERE sender IS ? '+
        'AND at>=? AND at<? AND seq<? ORDER BY at DESC,seq DESC LIMIT ?')
        .all(sender,Math.max(cutoff,start),end,until,limit) as unknown as HistoryRow[];
    },
    recap(start,end,until) {
      return db.prepare("SELECT seq,id,at,sender,body,clipped FROM model_messages WHERE sender IS NOT NULL "+
        "AND at>=? AND at<? AND seq<? AND body<>'' ORDER BY at DESC,seq DESC LIMIT 501")
        .all(Math.max(cutoff,start),end,until) as unknown as HistoryRow[];
    },
    recent(before) {
      return db.prepare("SELECT seq,id,at,sender,body,clipped FROM model_messages WHERE seq<? AND at>=? "+
        "AND body<>'' ORDER BY seq DESC LIMIT 128").all(before,cutoff) as unknown as HistoryRow[];
    },
  };
}
