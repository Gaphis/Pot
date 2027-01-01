import { locations } from './topic-sources.js';
import { redactCredentials } from '../shared/sensitive-text.js';
import { createHash } from 'node:crypto';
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
export type HistoryRow = {seq:number; at:number; sender:string|null; body:string; clipped:number; id:string};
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

export interface HistoryReader {
  readonly cutoff:number;
  anchor(id:string):{seq:number;hidden:boolean}|undefined;
  quotedSender(id:string,sender:string,until:number):string|null|undefined;
  senderByPrefix(prefix:string):string|undefined;
  media(id:string):string[];
  exact(sender:string|null,start:number,end:number,until:number,limit:number):HistoryRow[];
  recap(start:number,end:number,until:number):HistoryRow[];
  recent(before:number):HistoryRow[];
}

function actor(room:HistoryReader, requester:Message, sender:string, until:number) {
  if (sender==='bot') return null;
  if (sender==='me') return scoped(requester.groupId,requester.userId);
  if (sender==='quoted') {
    // Resolve the actual reply edge, never a name or an ID supplied by the model.
    return room.quotedSender(scoped(requester.groupId,requester.id),scoped(requester.groupId,requester.userId),until);
  }
  if (/^#[\w-]{12}$/.test(sender)) {
    return room.senderByPrefix(Buffer.from(sender.slice(1),'base64url').toString('hex'));
  }
  return scoped(requester.groupId,sender);
}

// Query the database again between chunks. The room may have been evicted,
// permission revoked or retention changed while the event loop was yielding.
export async function searchHistory(open:()=>HistoryReader, requester:Message,
    firstId:string, request:HistoryRequest, signal:AbortSignal) {
  signal.throwIfAborted();
  const room=open();
  const {cutoff}=room;
  const anchor=room.anchor(scoped(requester.groupId,firstId));
  if (anchor?.hidden && request.name==='history_exact' && request.args.sender==='quoted')
    return {items:[],status:'unknown_sender'};
  if (!anchor || anchor.hidden) throw new BridgeError('HISTORY_UNAVAILABLE','Missing archive boundary.');
  const until=anchor.seq;
  const count=request.name==='group_recap' ? 500 : request.args.limit ?? 6;
  const self=scoped(requester.groupId,requester.userId);
  const project=(row:HistoryRow,offset=0):HistoryHit=>{
    const sender=row.sender===null ? 'bot' : row.sender===self ? 'me' :
      '#'+Buffer.from(row.sender,'hex').toString('base64url').slice(0,12);
    const media=open().media(row.id);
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
    const key=actor(room,requester,sender ?? 'me',until);
    if (key===undefined) return {items:[],status:'unknown_sender'};
    const rows=room.exact(key,start,end,until,count+1);
    return {items:rows.slice(0,count).reverse().map(row=>project(row)),status:rows.length>count?'partial':'complete'};
  }
  if (request.name==='group_recap') {
    const [start,end]=bounds(request.args.from,request.args.to,requester.timestamp);
    const rows=room.recap(start,end,until);
    const items=rows.slice(0,500).reverse().map(row=>({
      time:beijing(row.at),sender:'member',text:boundedText(redactCredentials(row.body),360),
      clipped:!!row.clipped || Buffer.byteLength(row.body)>360,
    }));
    return {items,status:rows.length>500 || cutoff>start || items.some(row=>row.clipped)?'partial':'complete'};
  }
  const score=ranker(request.args);
  const best:{row:HistoryRow; score:number; offset:number}[]=[];
  const deadline=performance.now()+2500;
  let before=until, partial=false;
  for (;;) {
    signal.throwIfAborted();
    const rows=open().recent(before);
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
