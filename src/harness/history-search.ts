import { locations } from './topic-sources.js';
import { redactCredentials } from '../shared/sensitive-text.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { z } from 'zod';
import { BridgeError } from '../shared/errors.js';
import type { Message } from './contracts.js';
import { boundedText } from './gate-summary.js';
import { beijing, parseTime } from './timing.js';

const limit = z.int().min(1).max(10).optional();
const clock = /^\d\d:\d\d(?::\d\d)?$/;
const dated = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d)?$/;

// Both clocks without dates mean the day of the question in Beijing, even
// if a queued lookup runs after midnight. A cross-day range needs both dates.
export function bounds(from:string,to:string,at:number) {
  if (clock.test(from) && clock.test(to)) {
    const day=beijing(at).slice(0,10)+' ';
    return [parseTime(day+from),parseTime(day+to)] as const;
  }
  if (!dated.test(from) || !dated.test(to)) throw new RangeError('Invalid time range.');
  return [parseTime(from),parseTime(to)] as const;
}

export const exactArgs = z.strictObject({
  sender:z.string().trim().refine(s=>s.length>0 && s.length<=128).optional(),
  from:z.string(), to:z.string(), limit,
}).refine(({from,to})=>{
  try {
    const [start,end]=bounds(from,to,0);
    return start<end;
  } catch { return false; }
});
export const fuzzyArgs = z.strictObject({
  query: z.string().trim().min(1).max(180),
  terms: z.array(z.string().trim().min(1).max(32)).max(6).optional(),
  limit,
});
export type HistoryRequest =
  | {name:'group_recap';args:{from:string;to:string}}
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

function actor(db:DatabaseSync, requester:Message, sender:string, until:number, cutoff:number) {
  if (sender==='bot') return null;
  if (sender==='me') return scoped(requester.groupId,requester.userId);
  if (sender==='quoted') {
    // Resolve the actual reply edge of the focused message inside this room.
    // Never trust a quoted name, forwarded text or an ID from the model.
    const row=db.prepare('SELECT p.sender FROM model_messages c JOIN model_messages p ON c.reply=p.id '+
      'WHERE c.id=? AND c.sender=? AND c.seq>=? AND p.seq<? AND c.at>=? AND p.at>=?')
      .get(scoped(requester.groupId,requester.id),scoped(requester.groupId,requester.userId),
        until,until,cutoff,cutoff);
    return row?.sender as string|null|undefined;
  }
  if (/^#[\w-]{12}$/.test(sender)) {
    // GateHistory exposes a 9-byte prefix of the scoped sender digest.
    const prefix=Buffer.from(sender.slice(1),'base64url').toString('hex');
    const rows=db.prepare('SELECT DISTINCT sender FROM model_messages WHERE sender>=? AND sender<? LIMIT 2')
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
  const anchor=db.prepare('SELECT seq,model_hidden FROM messages WHERE id=? AND at>=?')
    .get(scoped(requester.groupId,firstId),cutoff);
  if (anchor?.model_hidden && request.name==='history_exact' && request.args.sender==='quoted')
    return {items:[],status:'unknown_sender'};
  if (!anchor || anchor.model_hidden) throw new BridgeError('HISTORY_UNAVAILABLE','Missing archive boundary.');
  const until=Number(anchor.seq);
  const count=request.name==='group_recap' ? 500 : request.args.limit ?? 6;
  const self=scoped(requester.groupId,requester.userId);
  const project=(row:Row,offset=0):HistoryHit=>{
    const sender=row.sender===null ? 'bot' : row.sender===self ? 'me' :
      '#'+Buffer.from(row.sender,'hex').toString('base64url').slice(0,12);
    const media=open().db.prepare('SELECT kind FROM media WHERE message=? AND quoted=0 ORDER BY position LIMIT 8')
      .all(row.id).map(f=>String(f.kind));
    // Redact the complete stored value before slicing. A snippet may begin
    // halfway through a credential written by an older version.
    const body=redactCredentials(row.body);
    let start=body===row.body && offset>96 && Buffer.byteLength(body)>496 ? offset-48 : 0;
    if (start && /[\uDC00-\uDFFF]/.test(body[start]!)) start--;
    const text=boundedText((start?'…':'')+body.slice(start),496);
    const hit:HistoryHit={time:beijing(row.at),sender,text,...(media.length && {media}),
      ...(row.clipped || text!==row.body ? {clipped:true} : {})};
    locations.set(hit,{id:row.id,seq:row.seq,start});
    return hit;
  };
  if (request.name==='history_exact') {
    const {sender,from,to}=request.args;
    const [start,end]=bounds(from,to,requester.timestamp);
    const key=actor(db,requester,sender ?? 'me',until,cutoff);
    if (key===undefined) return {items:[],status:'unknown_sender'};
    const rows=db.prepare('SELECT seq,id,at,sender,body,clipped FROM model_messages m WHERE sender IS ? '+
      'AND at>=? AND at<? AND seq<? ORDER BY at DESC,seq DESC LIMIT ?')
      .all(key,Math.max(cutoff,start),end,until,count+1) as unknown as Row[];
    return {items:rows.slice(0,count).reverse().map(row=>project(row)),status:rows.length>count?'partial':'complete'};
  }
  if (request.name==='group_recap') {
    const [start,end]=bounds(request.args.from,request.args.to,requester.timestamp);
    const rows=db.prepare("SELECT seq,id,at,sender,body,clipped FROM model_messages WHERE sender IS NOT NULL "+
      "AND at>=? AND at<? AND seq<? AND body<>'' ORDER BY at DESC,seq DESC LIMIT 501")
      .all(Math.max(cutoff,start),end,until) as unknown as Row[];
    const items=rows.slice(0,500).reverse().map(row=>({
      time:beijing(row.at),sender:'member',text:boundedText(redactCredentials(row.body),360),
      clipped:!!row.clipped || Buffer.byteLength(row.body)>360,
    }));
    return {items,status:rows.length>500 || cutoff>start || items.some(row=>row.clipped)?'partial':'complete'};
  }
  const score=ranker(request.args);
  const best:{row:Row; score:number; offset:number}[]=[];
  const deadline=performance.now()+2500;
  let before=until, partial=false;
  for (;;) {
    signal.throwIfAborted();
    const room=open();
    const rows=room.db.prepare('SELECT seq,id,at,sender,body,clipped FROM model_messages m WHERE seq<? AND at>=? '+
      'AND body<>\'\' ORDER BY seq DESC LIMIT 128').all(before,room.cutoff) as unknown as Row[];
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
