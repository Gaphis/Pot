import { z } from 'zod';
import { BridgeError, publicPage, webQuery, webResult, type WebLink, type WebResult, type TokenUsage } from './protocol.js';

const response = z.object({results:z.array(z.unknown()).max(50)});
const row = z.object({
  title:z.string(),url:z.string(),
  summary:z.string().nullish(),snippet:z.string().nullish(),date:z.string().nullish(),
});
function clean(value:string, limit:number) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,limit);
}

// Only the fixed DeepSeek endpoint receives its provider key.
export async function searchWeb(query:string, enabled:boolean, signal:AbortSignal,apiKey=process.env.DEEPSEEK_API_KEY) {
  if (!enabled) throw new BridgeError('DISABLED','DeepSeek search disabled.');
  const key=apiKey?.trim();
  if (!key) throw new BridgeError('NO_KEY','DeepSeek key missing.');
  const res=await fetch('https://api.deepseek.com/v1/tools/search',{
    method:'POST',signal,redirect:'error',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
    body:JSON.stringify({query:webQuery.parse(query),count:6,need_content:false}),
  });
  if (!res.ok) {
    await res.body?.cancel();
    const status:Record<number,string>={401:'AUTH_FAILED',402:'INSUFFICIENT_BALANCE',429:'RATE_LIMITED'};
    throw new BridgeError(status[res.status] ?? 'SEARCH_HTTP_'+res.status,'Web search unavailable.');
  }
  const bytes:Uint8Array[]=[];
  let size=0;
  if (!res.body) throw new BridgeError('SEARCH_RESPONSE','Missing search response.');
  for await (const part of res.body) {
    size+=part.byteLength;
    if (size>1024*1024) throw new BridgeError('SEARCH_RESPONSE','Search response exceeds limit.');
    bytes.push(part);
  }
  const data=response.parse(JSON.parse(Buffer.concat(bytes).toString('utf8')));
  const results:WebResult[]=[];
  for (const raw of data.results) {
    const hit=row.safeParse(raw).data;
    if (!hit || !URL.canParse(hit.url) || results.some(r=>r.url===hit.url)) continue;
    const item=webResult.safeParse({
      title:clean(hit.title,180),url:hit.url,
      date:hit.date?.match(/^\d{4}-\d\d-\d\d/)?.[0],
      summary:clean(hit.summary || hit.snippet || '',600),
    });
    if (item.success) results.push(item.data);
    if (results.length===6) break;
  }
  if (!results.length && data.results.length) throw new BridgeError('SEARCH_RESPONSE','No usable search result.');
  return {results};
}

// Accept links only from provider events, never URLs invented in assistant text.
export class SearchSources {
  private completed = false;
  private failure = 'SEARCH_NOT_CALLED';
  private readonly citations = new Map<string,WebLink>();
  private readonly candidates = new Map<string,WebLink>();

  private add(raw:unknown, cited=false) {
    const source = z.object({url:publicPage,title:z.string().optional()}).safeParse(raw).data;
    if (!source) return;
    const links = cited ? this.citations : this.candidates;
    if (links.size < 12) links.set(source.url,{
      url:source.url,title:clean(source.title ?? '',180) || new URL(source.url).hostname,
    });
  }

  private item(raw:unknown) {
    const item = raw as {type?:string;status?:string;action?:{sources?:unknown[];url?:string};
      content?:{annotations?:{type?:string}[]}[]} | null;
    if (item?.type==='web_search_call' && item.status!=='completed') {
      this.failure = item.status==='failed' ? 'SEARCH_FAILED' : 'SEARCH_INCOMPLETE';
    }
    if (item?.type==='web_search_call' && item.status==='completed') {
      this.completed = true;
      if (item.action?.url) this.add(item.action);
      if (Array.isArray(item.action?.sources)) for (const s of item.action.sources) this.add(s);
    }
    if (item?.type==='message' && Array.isArray(item.content)) {
      for (const part of item.content) if (Array.isArray(part?.annotations)) {
        for (const a of part.annotations) if (a?.type==='url_citation') this.add(a,true);
      }
    }
  }

  capture(raw:unknown) {
    const event=raw as {type?:string;item?:unknown;annotation?:{type?:string};response?:{output?:unknown[]}}|null;
    if (event?.type==='response.web_search_call.completed') this.completed=true;
    if (event?.type==='response.web_search_call.failed') this.failure='SEARCH_FAILED';
    if (event?.type==='response.web_search_call.in_progress'||event?.type==='response.web_search_call.searching') {
      this.failure='SEARCH_INCOMPLETE';
    }
    if (event?.type==='response.output_item.done'||event?.type==='response.output_item.added') this.item(event.item);
    if (event?.type==='response.output_text.annotation.added' && event.annotation?.type==='url_citation') {
      this.add(event.annotation,true);
    }
    if ((event?.type==='response.completed'||event?.type==='response.done') && Array.isArray(event.response?.output)) {
      for (const item of event.response.output) this.item(item);
    }
  }

  results(usage?:TokenUsage) {
    if (!this.completed) throw new BridgeError(this.failure,'Hosted search did not complete.',usage);
    const urls = new Set([...this.citations.keys(),...this.candidates.keys()]);
    return [...urls].slice(0,6).map(url=>this.citations.get(url) ?? this.candidates.get(url)!);
  }
}
