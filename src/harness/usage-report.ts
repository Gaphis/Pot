import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { idFor,memberKey } from './member-id.js';
import { InputError } from '../shared/errors.js';
import { recognitionScope } from './recognition.js';
import { beijing } from './timing.js';
import { request,type UsageRequest } from './usage-record.js';
import { usageMarkdown } from './usage-markdown.js';

const filters=z.strictObject({
  from:z.iso.date().optional(),to:z.iso.date().optional(),
  by:z.enum(['scope','user','role','trigger','model','day']).default('scope'),
  result:z.enum(['all','success','failed','empty','retry']).default('all'),
  key:z.string().max(512).optional(),
  through:z.int().nonnegative().optional(),
});
const query=filters.extend({before:z.int().positive().optional()});
const download=filters.extend({mode:z.enum(['anonymous','identified'])});
export type UsageFilters=z.infer<typeof filters>;
export type UsageRow=UsageRequest & {id:number};
type Identity={groupId:string;users:string[]};
export type UsageGroup={key:string;label:string;scope?:string};

function groups(row:UsageRow,by:UsageFilters['by']):UsageGroup[] {
  const {origin}=row;
  if (by==='user' && origin?.users.length) return origin.users.map(label=>({
    key:origin.scope+'/'+label,label,scope:origin.scope,
  }));
  const label=by==='scope' ? origin?.scope??'system' : by==='user' ? 'system' :
    by==='role' ? row.role : by==='trigger' ? origin?.trigger??'system' :
    by==='model' ? [row.bridge,row.provider,row.model].filter(Boolean).join(' / ') : beijing(row.time).slice(0,10);
  return [{label,key:label}];
}

function totals() {
  return {calls:0,failed:0,empty:0,retries:0,input:0,output:0,cacheRead:0,cacheWrite:0,
    cachedInput:0,totalTokens:0,durationMs:0};
}
export type UsageTotals=ReturnType<typeof totals>;
function add(sum:UsageTotals,row:UsageRow) {
  const {input,output,cacheRead=0,cacheWrite=0,totalTokens,cacheReported}=row.usage;
  const allInput=input+cacheRead+cacheWrite;
  sum.calls++;
  sum.failed+=Number(row.failed);
  sum.empty+=Number(row.failureCode==='EMPTY_RESPONSE');
  sum.retries+=Number(row.attempt>1);
  sum.input+=allInput;
  sum.output+=output;
  sum.cacheRead+=cacheRead;
  sum.cacheWrite+=cacheWrite;
  if (cacheReported??row.usage.cacheRead!==undefined) sum.cachedInput+=allInput;
  sum.totalTokens+=totalTokens??allInput+output;
  sum.durationMs+=row.durationMs;
}

export function groupUsage(db:DatabaseSync,groupId:string,now=Date.now()) {
  const scope=recognitionScope(groupId);
  const day=beijing(now).slice(0,10);
  const start=Date.parse(day+'T00:00:00+08:00');
  const today=totals(),all=totals();
  const rows=db.prepare("SELECT id,data FROM requests WHERE json_extract(data,'$.origin.scope')=?");
  for (const data of rows.iterate(scope)) {
    const row={id:Number(data.id),...request.parse(JSON.parse(String(data.data)))};
    add(all,row);
    if (row.time>=start && row.time<start+86400000) add(today,row);
  }
  return {day,today,all};
}

const rawIdentity=z.strictObject({groupId:z.string().min(1).max(128),users:z.array(z.string().min(1).max(128)).max(64)});
function identityFor(row:UsageRow,data:unknown):Identity|undefined {
  if (!row.origin || typeof data!=='string') return;
  const identity=rawIdentity.parse(JSON.parse(data));
  if (recognitionScope(identity.groupId)!==row.origin.scope) return;
  if (identity.users.some((user,i)=>idFor(memberKey(identity.groupId,user))!==row.origin!.users[i])) return;
  return identity;
}

// The same snapshot boundary, filters and accounting rules govern the
// summary, cursor pages and both exports. Only the identified export joins IDs.
export function usageReport(db:DatabaseSync,body:unknown,exporting:boolean) {
  const filter=exporting?download.parse(body):query.parse(body);
  if (filter.from && filter.to && filter.from>filter.to) throw new InputError('起始日期不能晚于结束日期。');
  const through=filter.through??Number(db.prepare('SELECT max(id) AS id FROM requests').get()?.id??0);
  const before='before' in filter ? filter.before : undefined;
  const mode='mode' in filter ? filter.mode : undefined;
  const from=filter.from?Date.parse(filter.from+'T00:00:00+08:00'):0;
  const end=filter.to?Date.parse(filter.to+'T00:00:00+08:00')+86400000:Number.MAX_SAFE_INTEGER;
  const sql=mode==='identified' ?
    'SELECT r.id,r.data,i.data AS identity FROM requests r LEFT JOIN request_identities i ON i.request_id=r.id' :
    'SELECT r.id,r.data FROM requests r';
  const statement=db.prepare(sql+" WHERE r.id<=? AND json_extract(r.data,'$.time')>=? AND json_extract(r.data,'$.time')<? ORDER BY r.id DESC");
  const summary=totals();
  const buckets=new Map<string,UsageGroup & UsageTotals>();
  const items:UsageRow[]=[];
  const identities=new Map<number,Identity>();
  let next:number|undefined;
  for (const data of statement.iterate(before?Math.min(through,before-1):through,from,end)) {
    const id=Number(data.id);
    const row={id,...request.parse(JSON.parse(String(data.data)))};
    if (filter.result==='failed' && !row.failed || filter.result==='success' && row.failed ||
        filter.result==='empty' && row.failureCode!=='EMPTY_RESPONSE' || filter.result==='retry' && row.attempt===1) continue;
    const keys=groups(row,filter.by);
    if (filter.key!==undefined && !keys.some(item=>item.key===filter.key)) continue;
    if (mode || items.length<50) items.push(row);
    else {
      next=items.at(-1)!.id;
      if (before) break;
    }
    if (before) continue;
    add(summary,row);
    for (const group of keys) {
      if (filter.key!==undefined && group.key!==filter.key) continue;
      const sum=buckets.get(group.key)??{...group,...totals()};
      add(sum,row);
      buckets.set(group.key,sum);
    }
    if (mode==='identified') {
      const identity=identityFor(row,data.identity);
      if (identity) identities.set(id,identity);
    }
  }
  const ranked=[...buckets.values()].sort((a,b)=>b.totalTokens-a.totalTokens || b.calls-a.calls || a.key.localeCompare(b.key));
  if (mode) return usageMarkdown(mode,filter,summary,ranked,items,identities);
  return {through,items,next,...(!before && {summary,groups:ranked.slice(0,50),groupCount:ranked.length})};
}
