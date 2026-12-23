import { BridgeError, webQuery, webResults, type WebResult } from '../bridge/protocol.js';

export interface WebProvider {
  search(query:string, signal:AbortSignal):Promise<WebResult[]>;
}
export type WebEvidence = {
  status:'found'|'empty'|'failed'|'blocked';
  sources:{site:string; title:string; date?:string; summary:string}[];
};
export type SearchLog = {query:string; status:WebEvidence['status']; code?:string;
  links:Omit<WebResult,'summary'>[]};

export const today = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());

// Search calls have their own price and outcome. They do not produce model tokens.
export class WebLookup {
  readonly stats={calls:0,found:0,empty:0,failed:0,blocked:0};
  constructor(private readonly provider:WebProvider) {}

  async run(query:string, signal:AbortSignal, report:(log:SearchLog)=>void):Promise<WebEvidence> {
    signal.throwIfAborted();
    const checked=webQuery.safeParse(query);
    if (!checked.success) {
      this.stats.blocked++;
      report({query:'',status:'blocked',links:[]});
      return {status:'blocked',sources:[]};
    }
    this.stats.calls++;
    let results:WebResult[];
    try {
      results=webResults.parse(await this.provider.search(checked.data,signal));
      signal.throwIfAborted();
    } catch(err) {
      signal.throwIfAborted();
      this.stats.failed++;
      const code=err instanceof BridgeError ? err.code : 'SEARCH_FAILED';
      report({query:checked.data,status:'failed',links:[],code});
      if (code==='AUTH_FAILED'||code==='INSUFFICIENT_BALANCE') throw err;
      return {status:'failed',sources:[]};
    }
    const status=results.length?'found':'empty';
    this.stats[status]++;
    report({query:checked.data,status,links:results.map(({url,title,date})=>({url,title,date}))});
    return {status,sources:results.map(({url,title,date,summary})=>({
      site:new URL(url).hostname,title:title.slice(0,100),date,summary:summary.slice(0,380)
    }))};
  }
}
