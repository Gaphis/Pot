import { randomUUID } from 'node:crypto';
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType } from '@earendil-works/pi-ai';

type Step = {
  id:string; type:AuthPrompt['type']; message:string; placeholder?:string;
  options?:{id:string; label:string; description?:string}[];
};
type Link = {url:string;label?:string};
type Notice = {link?:string;linkId?:string;code?:string;instructions?:string;info?:string;links?:Link[]};
type Stage = 'start'|'select'|'prompt'|'browser'|'device'|'exchange'|'save';
type Failure={stage:Stage;code:string};
type Progress = {phase:'pending'|'success'|'cancelled'|'failed';provider:string;method:AuthType;
  prompt?:Step;notice?:Notice;progress?:string;failure?:Failure};

// Provider errors can include response bodies, redirect URLs or credentials.
// Report only a closed set of diagnoses and numeric HTTP status codes.
function failureCode(err:unknown){
  const message=err instanceof Error?err.message:'';
  if(/EADDRINUSE|Port 1455 is in use/i.test(message))return 'CALLBACK_BUSY';
  if(/state mismatch|missing oauth state/i.test(message))return 'STATE_MISMATCH';
  if(/callback URL|callback did not contain|authorization code|pasted callback/i.test(message))return 'BAD_CALLBACK';
  if(/device code login is not enabled/i.test(message))return 'DEVICE_DISABLED';
  if(/credential.*synchroniz/i.test(message))return 'CREDENTIAL_SYNC';
  const status=message.match(/(?:failed \(|failed with status |HTTP )(4\d\d|5\d\d)\b/i);
  if(status)return 'HTTP_'+status[1];
  for(let e=err,i=0;e instanceof Error && i<4;e=e.cause,i++){
    const code=(e as NodeJS.ErrnoException).code;
    if(code && ['ECONNREFUSED','ECONNRESET','ENOTFOUND','EAI_AGAIN','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT',
      'EADDRINUSE','EACCES','EPERM','ENOENT','ERR_MODULE_NOT_FOUND','ERR_TLS_CERT_ALTNAME_INVALID',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN'].includes(code))return code;
  }
  return /fetch failed|proxy response|network error/i.test(message)?'NETWORK':'PI_LOGIN';
}

function webUrl(value:string) {
  if(!URL.canParse(value))return;
  const url=new URL(value);
  if(url.username || url.password || url.protocol!=='https:')return;
  return url.href;
}

// Only the current interaction is visible to the Pi frame. Never store answers,
// the resolved Credential or provider exceptions in the browser-facing snapshot.
export class LoginFlow {
  private controller = new AbortController();
  private pending?:{step:Step;resolve:(value:string)=>void};
  private state:Progress;
  private stage:Stage='start';
  private done?:Promise<void>;

  constructor(provider:string,method:AuthType,private readonly report?:(failure?:Failure)=>void){
    this.state={phase:'pending',provider,method};
  }
  snapshot(){return this.state;}
  get currentStage(){return this.stage;}
  get running(){return this.state.phase==='pending';}

  // Only auth_url and device_code events can issue an id. Supplemental
  // documentation links and addresses sent by a browser cannot be launched.
  browserTarget(id:string){
    const {method,notice}=this.state;
    if(this.running && !this.controller.signal.aborted && method==='oauth' && notice?.linkId===id)
      return notice.link;
  }

  start(login:(interaction:AuthInteraction)=>Promise<unknown>){
    const {signal}=this.controller;
    const run=async()=>{
      const timer=setTimeout(()=>this.controller.abort(),15*60*1000);
      const {provider,method}=this.state;
      let phase:Progress['phase']='failed';
      let failure:Failure|undefined;
      try {
        await login({signal,prompt:p=>this.prompt(p),notify:e=>this.notify(e)});
        phase='success';
      } catch(err) {
        phase=signal.aborted?'cancelled':'failed';
        if(phase==='failed')failure={stage:this.stage,code:failureCode(err)};
      } finally {
        clearTimeout(timer);
        this.pending=undefined;
        this.state={provider,method,phase,...(failure && {failure})};
        if(phase!=='cancelled')this.report?.(failure);
      }
    };
    this.done=run();
  }

  async cancel(){
    this.controller.abort();
    await this.done;
  }

  private notify(event:AuthEvent){
    if(!this.running || this.controller.signal.aborted)return;
    if(event.type==='auth_url'){
      this.stage='browser';
      this.state.notice={link:webUrl(event.url),linkId:randomUUID(),instructions:event.instructions};
    }else if(event.type==='device_code'){
      this.stage='device';
      this.state.notice={link:webUrl(event.verificationUri),linkId:randomUUID(),code:event.userCode};
    }else if(event.type==='info'){
      const links=event.links?.flatMap(l=>{
        const url=webUrl(l.url);
        return url?[{url,label:l.label}]:[];
      });
      // Google AI Ultra publishes its terms immediately after its auth URL.
      this.state.notice={...this.state.notice,info:event.message,links};
    }else{
      if(/exchanging|exchange.*token/i.test(event.message))this.stage='exchange';
      this.state.progress=event.message;
    }
  }

  private async prompt(p:AuthPrompt) {
    const signal=p.signal?AbortSignal.any([this.controller.signal,p.signal]):this.controller.signal;
    signal.throwIfAborted();
    if(this.pending)throw new Error('Overlapping Pi prompt');
    if(p.type!=='manual_code')this.stage=p.type==='select'?'select':'prompt';
    const step:Step={id:randomUUID(),type:p.type,message:p.message};
    if(p.type==='select'){
      step.options=p.options.map(({id,label,description})=>({id,label,description}));
    }else step.placeholder=p.placeholder;
    this.state.prompt=step;
    return new Promise<string>((resolve,reject)=>{
      const clear=()=>{
        signal.removeEventListener('abort',aborted);
        delete this.state.prompt;
        this.pending=undefined;
      };
      const aborted=()=>{clear();reject(signal.reason);};
      this.pending={step,resolve:value=>{clear();resolve(value);}};
      signal.addEventListener('abort',aborted,{once:true});
    });
  }

  answer(id:string,value:string){
    const entry=this.pending;
    if(!entry || entry.step.id!==id)return false;
    if(entry.step.type==='select'){
      if(!entry.step.options?.some(option=>option.id===value))return false;
    }else{
      value=value.trim();
      if(/[\u0000-\u001f\u007f]/u.test(value))return false;
      // Pi config also accepts commands and variable interpolation. Web login
      // accepts literal credentials only, never a shell/config expression.
      if(this.state.method==='api_key' && (value.startsWith('!') || value.includes('$')))return false;
    }
    if(entry.step.type==='select' && value==='device_code')this.stage='device';
    else if(entry.step.type==='select' && value==='browser')this.stage='browser';
    else if(entry.step.type==='manual_code')this.stage='exchange';
    else if(entry.step.type==='secret')this.stage='save';
    entry.resolve(value);
    return true;
  }
}
