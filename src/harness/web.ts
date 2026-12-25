import { parseShareCard } from './share-card.js';
import { BridgeError, type WebFetchTask, publicPage, webQuery, webResults, type WebResult, type WebLink, type WebFetchResult } from '../bridge/protocol.js';

export interface WebProvider {
  search(query:string, signal:AbortSignal):Promise<WebResult[]>;
}
export type WebEvidence = {
  status:'found'|'partial'|'empty'|'failed'|'blocked';
  stage?:WebStage;
  sources:{site:string; title:string; date?:string; summary:string; url?:string}[];
  summary?:string;
};
export type SearchLog = {query:string; status:WebEvidence['status']|'cancelled'; code?:string; stage?:WebStage;
  links:Omit<WebResult,'summary'>[]};

export const today = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());

export type ResearchTask = {prompt:string;url?:string};
export type WebStage = 'search'|'fetch'|'summary';
export type WebProgress = {stage:WebStage; candidates:number; attempted:number; pages:number};
export interface ResearchTools {
  search?: (prompt:string,signal:AbortSignal,progress:()=>void)=>Promise<WebLink[]>;
  fetch: (url:string,signal:AbortSignal, options?:Pick<WebFetchTask,'format'|'allowedHosts'|'stopAtHosts'>)=>Promise<WebFetchResult>;
  summarize: (prompt:string,pages:WebFetchResult[],signal:AbortSignal,progress:()=>void)=>Promise<string>;
}

export function cancelledLookup(error:unknown) {
  return error instanceof BridgeError && ['QQ_DENIED','CANCELLED','TOOL_POLICY_CHANGED'].includes(error.code) ||
    error instanceof Error && error.name==='AbortError';
}

// A misbehaving adapter may ignore cancellation. Stop waiting for it
// and abort subsequent stages without accepting a late result.
function webDeadline(parent:AbortSignal,ms:number) {
  const stop=new AbortController();
  const signal=AbortSignal.any([parent,stop.signal]);
  const abort=(code:string)=>stop.abort(new BridgeError(code,'Web task stopped.'));
  let cancel!:()=>void;
  const stopped=new Promise<never>((_,reject)=>{cancel=()=>reject(signal.reason);});
  void stopped.catch(()=>{});
  signal.addEventListener('abort',cancel,{once:true});
  const limit=setTimeout(()=>abort('WEB_DEADLINE'),ms);
  return {
    signal,abort,
    wait:<T>(work:Promise<T>)=>Promise.race([work,stopped]),
    close(){
      clearTimeout(limit);
      signal.removeEventListener('abort',cancel);
      stop.abort();
    },
  };
}

// Each invocation owns its deadline. Only actual provider events or completed
// steps renew the idle timer. No event bodies are sent back across the bridge.
export class WebAgent {
  readonly stats={calls:0,searches:0,fetches:0,found:0,partial:0,empty:0,failed:0,blocked:0,cancelled:0};
  constructor(private readonly tools:(scope:string)=>ResearchTools|undefined,
      readonly providerIds:()=>string[]=()=>[],readonly available:(direct?:boolean)=>boolean=()=>true) {}

  async readCard(scope:string,url:string,signal:AbortSignal,allowed:()=>boolean=()=>true,
      report:(event:SearchLog)=>void=()=>{}) {
    const check=()=>{
      signal.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED','Card access revoked.');
    };
    check();
    const task=webDeadline(signal,30000);
    const finish=(status:SearchLog['status'],code?:string)=>{
      this.stats[status]++;
      report({status,stage:'fetch',code,query:'分享卡片',links:[]});
    };
    this.stats.calls++;
    try {
      const tools=this.tools(scope);
      if (!tools) throw new BridgeError('SEARCH_DISABLED','Page fetcher unavailable.');
      const result=await task.wait(parseShareCard(url,async (target,abort,options)=>{
        check();
        abort.throwIfAborted();
        this.stats.fetches++;
        return tools.fetch(target,abort,options);
      },task.signal));
      check();
      finish(result ? 'found' : 'empty');
      return result;
    } catch (error) {
      if (signal.aborted || !allowed() || cancelledLookup(error)) {
        finish('cancelled');
        check();
        throw error;
      }
      const code=error instanceof BridgeError ? error.code : 'WEBFETCH_FAILED';
      finish(code==='WEBFETCH_BLOCKED' ? 'blocked' : 'failed',code);
      return undefined;
    } finally { task.close(); }
  }

  async run(scope:string,task:ResearchTask,signal:AbortSignal,allowed:()=>boolean,
      report:(result:SearchLog)=>void, notify?:(progress:WebProgress)=>void):Promise<WebEvidence> {
    const tools=this.tools(scope);
    const prompt=webQuery.safeParse(task.prompt).data;
    const direct=task.url===undefined?undefined:publicPage.safeParse(task.url).data;
    const pages:WebFetchResult[]=[];
    let stage:WebStage=direct?'fetch':'search';
    let candidates=0,attempted=0;
    const finish=(status:WebEvidence['status'],summary?:string,code?:string):WebEvidence=>{
      this.stats[status]++;
      const links=pages.map(({title,url})=>({title,url}));
      report({status,stage,query:status==='blocked'?'':prompt??'',links,code});
      return {status,stage,summary,sources:links.map(link=>({...link,site:new URL(link.url).hostname,summary:''}))};
    };
    signal.throwIfAborted();
    if (!tools || !allowed() || !prompt || (task.url!==undefined && !direct)) return finish('blocked');
    this.stats.calls++;
    const taskLimit=webDeadline(signal,240000);
    const {signal:deadline,abort}=taskLimit;
    let idle:NodeJS.Timeout|undefined;
    const check=()=>{
      if (!allowed()) abort('WEBFETCH_BLOCKED');
      deadline.throwIfAborted();
    };
    const progress=()=>{
      if (deadline.aborted) return;
      if (!allowed()) return abort('WEBFETCH_BLOCKED');
      clearTimeout(idle);
      idle=setTimeout(()=>abort('WEB_IDLE'),60000);
      notify?.({stage,candidates,attempted,pages:pages.length});
    };
    const wait=async<T>(work:Promise<T>)=>{
      const result=await taskLimit.wait(work);
      check();
      return result;
    };
    const errorCode=(err:unknown)=>err instanceof BridgeError ? err.code :
      {search:'SEARCH_FAILED',fetch:'WEBFETCH_FAILED',summary:'SUMMARY_FAILED'}[stage];
    try {
      let urls:string[];
      if (direct) urls=[direct];
      else {
        if(!tools.search)return finish('failed',undefined,'SEARCH_DISABLED');
        this.stats.searches++;
        progress();
        const found=await wait(tools.search(prompt,deadline,progress));
        urls=[...new Set(found.flatMap(r=>{
          const url=publicPage.safeParse(r.url).data;
          return url?[url]:[];
        }))].slice(0,3);
        if(!urls.length)return found.length ? finish('blocked',undefined,'NO_PUBLIC_SOURCE') : finish('empty');
      }
      candidates=urls.length;
      stage='fetch';
      let error:string|undefined;
      for(const url of urls){
        check();
        this.stats.fetches++;
        attempted++;
        progress();
        try {
          const page=await wait(tools.fetch(url,deadline));
          if(!page.content.trim())throw new BridgeError('WEBFETCH_EMPTY','Empty page.');
          if (!pages.some(p=>p.url===page.url)) pages.push(page);
          if (pages.length===2) break;
        } catch (err) { check(); error=errorCode(err); }
      }
      if(!pages.length)return finish(error==='WEBFETCH_BLOCKED'?'blocked':'failed',undefined,error);
      check();
      stage='summary';
      progress();
      const summary=(await wait(tools.summarize(prompt,pages,deadline,progress))).trim();
      if(!summary)return finish('failed',undefined,'SUMMARY_EMPTY');
      if(summary==='NONE')return finish('empty',undefined,'NO_EVIDENCE');
      return finish(error?'partial':'found',summary,error);
    } catch (error) {
      if(signal.aborted){
        this.stats.cancelled++;
        report({query:'',links:[],status:'cancelled',stage});
        signal.throwIfAborted();
      }
      const code=errorCode(deadline.aborted ? deadline.reason : error);
      return finish(code==='WEBFETCH_BLOCKED'?'blocked':'failed',undefined,code);
    } finally {
      clearTimeout(idle);
      taskLimit.close();
    }
  }
}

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
