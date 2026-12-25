import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { z } from 'zod';
import { BridgeError } from '../bridge/protocol.js';
import type { Message } from './contracts.js';
import { boundedText } from './gate-summary.js';
import { beijing, parseTime } from './timing.js';

const localTime = z.string().regex(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d)?$/);
const limit = z.int().min(1).max(10).optional();
export const exactArgs = z.strictObject({
  sender: z.string().trim().min(1).max(128).describe('me 表示提问者，bot 表示机器人，其他成员填本群消息中的 userId'),
  from: localTime.describe('北京时间起点，含该时刻'), to: localTime.describe('北京时间终点，不含该时刻'),
  limit,
}).refine(a => { try { return parseTime(a.from) < parseTime(a.to); } catch { return false; } });
export const fuzzyArgs = z.strictObject({
  query: z.string().trim().min(1).max(180),
  terms: z.array(z.string().trim().min(1).max(32)).max(6).optional()
    .describe('聊天中可能出现的关键词、简称和近义词，供本地召回'),
  limit,
});
export type HistoryRequest =
  | {name:'history_exact'; args:z.infer<typeof exactArgs>}
  | {name:'history_fuzzy'; args:z.infer<typeof fuzzyArgs>};
export type HistoryHit = {time:string; sender:string; text:string; clipped?:boolean; media?:string[]};
type Row = {seq:number; at:number; sender:string|null; body:string; clipped:number; id:string};
const scoped = (group:string,id:string) => createHash('sha256').update(JSON.stringify([group,id])).digest('hex');
const normalize = (text:string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();

function ranker(input:z.infer<typeof fuzzyArgs>) {
  const exact = normalize(input.query);
  const terms = new Set((input.terms ?? []).map(normalize));
  for (const word of exact.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(word) && word.length>2) {
      for (let i=0; i<word.length-1; i++) terms.add(word.slice(i,i+2));
    } else if (word.length>1) terms.add(word);
  }
  const tokens = [...terms].filter(Boolean).slice(0,32);
  return (body:string) => {
    const text=normalize(body);
    let offset=text.indexOf(exact);
    let score=offset>=0 ? 100 : 0;
    let longest=offset>=0 ? Infinity : 0;
    for (const token of tokens) {
      const at=text.indexOf(token);
      if (at<0) continue;
      score+=Math.min(12,token.length);
      if (token.length>longest) {longest=token.length;offset=at;}
    }
    return {score,offset};
  };
}

function actor(db:DatabaseSync, requester:Message, sender:string) {
  if (sender==='bot') return null;
  if (sender==='me') return scoped(requester.groupId,requester.userId);
  if (/^#[\w-]{12}$/.test(sender)) {
    // GateHistory exposes a 9-byte prefix of the scoped sender digest.
    const prefix=Buffer.from(sender.slice(1),'base64url').toString('hex');
    const rows=db.prepare('SELECT DISTINCT sender FROM messages WHERE sender>=? AND sender<? LIMIT 2')
      .all(prefix,prefix+'g');
    return rows.length===1 ? String(rows[0]!.sender) : undefined;
  }
  return scoped(requester.groupId,sender);
}

// Query the database again between chunks. The room may have been evicted,
// permission revoked or retention changed while the event loop was yielding.
export async function searchHistory(open:()=>{db:DatabaseSync; cutoff:number}, requester:Message,
    firstId:string, request:HistoryRequest, signal:AbortSignal) {
  signal.throwIfAborted();
  const {db,cutoff}=open();
  const anchor=db.prepare('SELECT seq FROM messages WHERE id=? AND at>=?')
    .get(scoped(requester.groupId,firstId),cutoff);
  if (!anchor) throw new BridgeError('HISTORY_UNAVAILABLE','Missing archive boundary.');
  const until=Number(anchor.seq);
  const count=request.args.limit ?? 6;
  const self=scoped(requester.groupId,requester.userId);
  const live='NOT EXISTS (SELECT 1 FROM archive_receipts r WHERE r.id=m.id AND r.withdrawn=1)';
  const project=(row:Row,offset=0):HistoryHit=>{
    const sender=row.sender===null ? 'bot' : row.sender===self ? 'me' :
      '#'+Buffer.from(row.sender,'hex').toString('base64url').slice(0,12);
    const media=open().db.prepare('SELECT kind FROM media WHERE message=? AND quoted=0 ORDER BY position LIMIT 8')
      .all(row.id).map(f=>String(f.kind));
    // Show the matching part of long messages, not a disconnected prefix.
    let start=offset>96 && Buffer.byteLength(row.body)>496 ? offset-48 : 0;
    if (start && /[\uDC00-\uDFFF]/.test(row.body[start]!)) start--;
    const text=boundedText((start?'…':'')+row.body.slice(start),496);
    return {time:beijing(row.at),sender,text,...(media.length && {media}),
      ...(row.clipped || text!==row.body ? {clipped:true} : {})};
  };
  if (request.name==='history_exact') {
    const {sender,from,to}=request.args;
    const key=actor(db,requester,sender);
    if (key===undefined) return {items:[],status:'unknown_sender'};
    const rows=db.prepare('SELECT seq,id,at,sender,body,clipped FROM messages m WHERE sender IS ? '+
      'AND at>=? AND at<? AND seq<? AND '+live+' ORDER BY at DESC,seq DESC LIMIT ?')
      .all(key,Math.max(cutoff,parseTime(from)),parseTime(to),until,count+1) as unknown as Row[];
    return {items:rows.slice(0,count).reverse().map(row=>project(row)),status:rows.length>count?'partial':'complete'};
  }
  const score=ranker(request.args);
  const best:{row:Row; score:number; offset:number}[]=[];
  const deadline=performance.now()+2500;
  let before=until, partial=false;
  for (;;) {
    signal.throwIfAborted();
    const room=open();
    const rows=room.db.prepare('SELECT seq,id,at,sender,body,clipped FROM messages m WHERE seq<? AND at>=? '+
      'AND body<>\'\' AND '+live+' ORDER BY seq DESC LIMIT 128').all(before,room.cutoff) as unknown as Row[];
    for (const row of rows) {
      const value=score(row.body);
      if (value.score>0) best.push({row,...value});
    }
    best.sort((a,b)=>b.score-a.score || b.row.seq-a.row.seq);
    best.length=Math.min(best.length,20);
    if (rows.length<128) break;
    before=rows.at(-1)!.seq;
    if (performance.now()>=deadline) {partial=true;break;}
    await yieldTurn();
  }
  const end=open();
  return {items:best.filter(({row})=>row.at>=end.cutoff).map(({row,offset})=>project(row,offset)),status:partial?'partial':'ranked'};
}
