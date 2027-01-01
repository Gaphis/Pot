import { BridgeError, type TokenUsage, type TransportFailure } from '../../../../shared/errors.js';
import { reportedUsage } from './provider-usage.js';

type ProviderResponse = {status:number;headers:Record<string,string>};
type Failure = {
  provider:string;
  stopReason?:string;
  errorMessage?:string;
  error?:unknown;
  usage?:TokenUsage;
  output?:boolean;
};

const network=/(?:fetch failed|network.?error|connection.?(?:error|refused|reset|lost|closed)|socket.?hang.?up|dns|enotfound|eai_again|econn(?:refused|reset)|und_err_(?:connect_)?timeout)/iu;
const timeout=/(?:timed?\s*out|timeout|deadline exceeded)/iu;
const rate=/(?:rate.?limit|too many requests|slow.?down|throttl)/iu;
const overload=/(?:overload|server.?busy|high demand|at capacity|temporarily unavailable|service unavailable|internal.?server.?error)/iu;
const interrupted=/(?:stream.?(?:was.?)?interrupted|stream.?ended|unexpected eof|incomplete response|upstream.?stream|unable to forward)/iu;
const preconnectCodes=new Set(['ECONNREFUSED','ENOTFOUND','EAI_AGAIN']);
const temporaryStatuses=new Set([409,429,500,502,503,520,525]);

function retryAfter(headers:unknown) {
  if (!headers || typeof headers!=='object') return;
  const value=(name:string)=>{
    const raw=headers instanceof Headers ? headers.get(name)
      : Object.entries(headers).find(([key])=>key.toLowerCase()===name)?.[1];
    return typeof raw==='string' ? raw.trim() : undefined;
  };
  const millis=value('retry-after-ms');
  const raw=value('retry-after');
  const decimal=/^\d+(?:\.\d+)?$/u;
  let delay:number;
  if (millis && decimal.test(millis)) delay=Number(millis);
  else if (raw && decimal.test(raw)) delay=Number(raw)*1000;
  else if (raw && /GMT$/i.test(raw)) delay=Date.parse(raw)-Date.now();
  else return;
  if (!Number.isFinite(delay)) return;
  return Math.max(0,Math.min(86_400_000,Math.ceil(delay)));
}

// SDKs wrap their transport exceptions. Inspect a bounded cause chain once.
// Raw strings are local hints only. They never determine an HTTP status or
// leave the bridge, including in the message sent to the host.
function inspectFailure(error:unknown,errorMessage?:string) {
  const fragments:string[]=[];
  if (errorMessage) fragments.push(errorMessage.slice(0,2048));
  const seen=new Set<object>();
  let status:number|undefined, retryAfterMs:number|undefined, preconnect=false;
  let current=error;
  while (current && typeof current==='object' && !seen.has(current) && seen.size<6) {
    seen.add(current);
    const item=current as Record<string,unknown>;
    const response=item.response && typeof item.response==='object' ?
      item.response as Record<string,unknown> : undefined;
    const code=item.status ?? response?.status;
    if (typeof code==='number' && Number.isInteger(code) && code>=100 && code<=599) status??=code;
    retryAfterMs??=retryAfter(item.headers ?? response?.headers);
    if (typeof item.code==='string') preconnect ||= preconnectCodes.has(item.code.toUpperCase());
    for (const part of [item.name,item.message,item.code]) {
      if (typeof part==='string') fragments.push(part.slice(0,2048));
    }
    current=item.cause;
  }
  const details=fragments.join(' ');
  preconnect ||= /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b|connection refused|dns lookup failed/iu.test(details);
  return {status,retryAfterMs,details,preconnect};
}

const temporaryErrors=new Set(['api_error','server_error','overloaded_error']);

export class ProviderAttempt {
  private status?:number;
  private retryAfterMs?:number;
  private responded=false;
  private streamed=false;
  private outputStarted=false;
  private apiError=false;
  reportedUsage?:TokenUsage;

  observeResponse(response:ProviderResponse) {
    this.responded=true;
    if(response.status>=400 && response.status<=599)this.status=response.status;
    this.retryAfterMs=retryAfter(response.headers) ?? this.retryAfterMs;
  }

  observeStream(event:unknown) {
    this.streamed=true;
    this.reportedUsage=reportedUsage(event)??this.reportedUsage;
    const frame=event as {type?:string;code?:string;error?:{type?:string;code?:string};
      response?:{error?:{code?:string;type?:string};output?:unknown[]}}|null;
    const error=frame?.response?.error??frame?.error;
    const code=error?.code??error?.type??frame?.code;
    if (typeof code==='string' && temporaryErrors.has(code.toLowerCase())) this.apiError=true;
    // An error envelope and response lifecycle metadata do not establish
    // that a text block or a tool invocation has already been produced.
    if (frame?.response?.output?.length || !['response.created','response.queued','response.in_progress','response.failed','error'].includes(frame?.type??''))
      this.outputStarted=true;
  }

  failure({provider,stopReason,errorMessage,error,usage,output}:Failure) {
    const failure=inspectFailure(error,errorMessage);
    this.status ??= failure.status;
    this.retryAfterMs ??= failure.retryAfterMs;
    const {details,preconnect}=failure;
    usage??=this.reportedUsage;
    const explicitApiError=this.apiError || /\b(?:api_error|server_error|overloaded_error)\b/iu.test(details) ||
      /^api error[.!]?$/iu.test(errorMessage?.trim()??'');
    const clean=!this.outputStarted && !output && !usage && stopReason!=='aborted';
    let kind:TransportFailure['kind'];
    if(this.status===401 || this.status===402)kind='account';
    else if(this.status===429)kind='rate_limit';
    else if(this.status===408 || this.status===504 || this.status===524)kind='timeout';
    else if(this.status===409 || this.status!==undefined && this.status>=500)kind='overload';
    else if(this.status!==undefined && this.status>=400)kind='rejected';
    else if(this.apiError && clean)kind='api_error';
    else if(timeout.test(details))kind='timeout';
    else if(stopReason==='aborted' || interrupted.test(details))kind='interrupted';
    else if(network.test(details) || preconnect)kind=this.responded || this.streamed ? 'interrupted' : 'network';
    else if(rate.test(details))kind='rate_limit';
    else if(explicitApiError)kind='api_error';
    else if(overload.test(details))kind='overload';
    else kind=this.responded || this.streamed ? 'interrupted' : 'unknown';
    const temporaryStatus=this.status!==undefined && temporaryStatuses.has(this.status);
    const retryable=kind==='network' ? clean && !this.responded && preconnect :
      clean && (temporaryStatus || (this.status===undefined && explicitApiError)) &&
        (kind==='overload' || kind==='api_error' || kind==='rate_limit');
    const transport:TransportFailure={kind,retryable,
      ...(this.status!==undefined && {status:this.status}),
      ...(this.retryAfterMs!==undefined && {retryAfterMs:this.retryAfterMs})};
    if(this.status===401)return new BridgeError('AUTH_FAILED','Authentication failed (HTTP 401).',usage,transport);
    if(this.status===402 && provider==='deepseek')
      return new BridgeError('INSUFFICIENT_BALANCE','DeepSeek balance exhausted (HTTP 402).',usage,transport);
    if(this.status===429)return new BridgeError('RATE_LIMITED','Rate limit reached (HTTP 429).',usage,transport);
    if(kind==='network')return new BridgeError('NETWORK_ERROR','Pi network request failed.',usage,transport);
    const reason=stopReason==='aborted' ? 'aborted' : stopReason==='length' ? 'length' : 'error';
    const hint=this.status ? ` (HTTP ${this.status})` : '';
    return new BridgeError('PROVIDER_ERROR',`Pi returned ${reason}${hint}.`,usage,transport);
  }
}

export function interruptedTransport(kind:'interrupted'|'timeout'='interrupted'):TransportFailure {
  return {kind,retryable:false};
}
