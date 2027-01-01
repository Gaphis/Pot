import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { qqAgent } from '../../network/qq.js';
import { BridgeError } from '../../shared/errors.js';
import type { Delivery,ImageSource,Message,OutputAdapter,Reply,SenderInfo } from '../../shared/channel.js';
import type { AudioSource } from '../../shared/audio.js';
import type { DocumentSource } from '../../shared/documents.js';
import { bindDocument,decode,decodeRecall,decodeUpload,encode,oneBotMaxPayload,settings,
  type MentionRoute,type OneBotDiagnostic,type Settings } from './codec.js';
import { downloadOneBotFile } from './files.js';

export type Recall = (group:string,messageId:string,userId:string)=>void;
type Receive=(message:Message,documents?:DocumentSource[],images?:ImageSource[],sender?:SenderInfo)=>void;
type Diagnostic=(code:OneBotDiagnostic)=>void;

class ActionError extends BridgeError {
  constructor(code:string,readonly frame?:any) {super(code,'OneBot action not confirmed.');}
}

function rejected(frame:unknown):frame is Record<string,unknown> {
  if (!frame || typeof frame!=='object') return false;
  const {status,retcode}=frame as Record<string,unknown>;
  return status==='failed' && Number.isSafeInteger(retcode) && retcode!==0 && retcode!==1;
}

function explicitReplyRejection(frame:unknown) {
  if (!rejected(frame)) return false;
  const data=frame.data as Record<string,unknown>|undefined;
  // Require the failure to describe the reply target in a single field.
  // A failed reply carrying invalid media is not a bad quote.
  const missing=/\b(?:quoted reply|reply|quoted?|referenced)(?: (?:message|target|segment|id)){0,2}(?: is| was)? (?:not found|missing|invalid|expired|withdrawn|recalled)\b|\b(?:invalid|missing|expired) (?:reply|quote)(?: id| message| segment)\b|(?:引用|回复)(?:的)?(?:原)?(?:消息|目标|消息段)?(?:已|被)?(?:不存在|未找到|无效|失效|过期|撤回)/iu;
  return [frame.msg,frame.wording,frame.message,data?.message,data?.msg].some(value=>
    typeof value==='string' && value.length<=1024 && missing.test(value));
}

// A quiet room still answers WebSocket ping. A dead peer may never emit
// either an application heartbeat or a TCP close.
function watchSocket(socket:WebSocket) {
  let missed=0;
  const alive=()=>{missed=0;};
  socket.on('pong',alive);
  socket.on('message',alive);
  const timer=setInterval(()=>{
    if (socket.readyState!==WebSocket.OPEN) return;
    if (++missed>=3) return socket.terminate();
    try { socket.ping(); } catch { socket.terminate(); }
  },30000);
  timer.unref();
  socket.once('close',()=>{
    clearInterval(timer);
    socket.off('message',alive);
    socket.off('pong',alive);
  });
}

/** One WebSocket carries events and replies for multiple independent conversations. */
export class OneBot implements OutputAdapter {
  supports(_groupId:string,kind:'card'|'image') { return kind==='image'; }
  readonly groupActivities=true;
  private readonly config: Settings;
  private socket?: WebSocket;
  private sequence = 0;
  private readonly pending = new Map<string, (frame?:unknown,error?: string) => void>();
  private readonly routes=new Map<string,MentionRoute>();
  private readonly diagnostics=new Set<OneBotDiagnostic>();

  private constructor(config: Settings) { this.config = config; }

  static attach(config: Settings, socket: WebSocket, receive:Receive, offline?: () => void, recall?: Recall,
      diagnostic?:Diagnostic) {
    const adapter = new OneBot(config);
    adapter.bind(socket, receive, offline, recall,diagnostic);
    return adapter;
  }

  private bind(socket: WebSocket, receive:Receive, offline?: () => void, recall?: Recall,diagnostic?:Diagnostic) {
    this.socket = socket;
    watchSocket(socket);
    socket.on('message', (raw, binary) => {
      if (binary || socket.readyState !== WebSocket.OPEN) return;
      let frame;
      try { frame = JSON.parse(raw.toString()); } catch { return; }
      if (frame?.post_type === 'meta_event') {
        if (frame.meta_event_type === 'heartbeat' && frame.status?.online === false) offline?.();
        return;
      }
      if (frame?.post_type==='notice') {
        const event=decodeRecall(this.config,frame);
        if (event) {
          this.routes.delete(event.groupId+'\0'+event.messageId);
          recall?.(event.groupId,event.messageId,event.userId);
        }
        else {
          const documents:DocumentSource[]=[];
          const message=decodeUpload(this.config,frame,documents);
          if (message) {
            this.bindDocuments(documents);
            receive(message,documents);
          }
        }
        return;
      }
      const finish = this.pending.get(frame?.echo);
      if (finish) {
        finish(frame,frame.status === 'ok' && frame.retcode === 0 ? undefined :
          frame.status==='failed' && frame.retcode===1404 ? 'UNSUPPORTED_ACTION' : 'ONEBOT_SEND');
        return;
      }
      const documents:DocumentSource[]=[],images:ImageSource[]=[],audio:AudioSource[]=[],sender:SenderInfo={};
      const message = decode(this.config, frame,documents,{
        images,audio,sender,
        forward:id=>signal=>this.request('get_forward_msg',{id},signal,12000),
        diagnostic:code=>{
          if (this.diagnostics.has(code)) return;
          this.diagnostics.add(code);
          diagnostic?.(code);
        },
        route:(message,target)=>{
          const key=message.groupId+'\0'+message.id;
          // Delivery targets belong to the original event, never a later replay.
          if (message.isSelf || this.routes.has(key)) return;
          this.routes.set(key,target);
          if (this.routes.size>2048) this.routes.delete(this.routes.keys().next().value!);
        },
      });
      if (message) {
        this.bindDocuments(documents);
        if (audio.length) sender.audio=audio;
        receive(message,documents.length?documents:undefined,images.length?images:undefined,sender);
      }
    });
    socket.once('close', () => {
      for (const finish of this.pending.values()) finish(undefined,'ONEBOT_DISCONNECTED');
    });
  }

  private bindDocuments(documents:DocumentSource[]) {
    for(const source of documents) bindDocument(source,async(handle,signal)=>{
      const params=handle.kind==='group'
        ? {group_id:Number(handle.peer),file_id:handle.fileId,...(handle.busId!==undefined && {busid:handle.busId})}
        : {user_id:Number(handle.peer),file_id:handle.fileId,...(handle.fileHash && {file_hash:handle.fileHash})};
      const data=await this.request(handle.kind==='group'?'get_group_file_url':'get_private_file_url',params,signal,12000);
      return downloadOneBotFile(data?.url,source.size,signal);
    });
  }

  private request(action:string,params:object,signal:AbortSignal,timeoutMs:number) {
    signal.throwIfAborted();
    const socket=this.socket;
    if(socket?.readyState!==WebSocket.OPEN) throw new BridgeError('ONEBOT_DISCONNECTED','Not connected.');
    const echo=String(++this.sequence);
    return new Promise<any>((resolve,reject)=>{
      const abort=()=>finish(undefined,'CANCELLED');
      const timer=setTimeout(()=>finish(undefined,'ONEBOT_TIMEOUT'),timeoutMs);
      const finish=(frame?:any,error?:string)=>{
        if(!this.pending.delete(echo))return;
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        if(error)reject(new ActionError(error,frame));
        else resolve(frame?.data);
      };
      this.pending.set(echo,finish);
      signal.addEventListener('abort',abort,{once:true});
      try{socket.send(JSON.stringify({action,params,echo}),error=>{if(error)finish(undefined,'ONEBOT_SEND');});}
      catch{finish(undefined,'ONEBOT_SEND');}
    });
  }

  destinations(){
    const {selfId,groups,friends}=this.config;
    return [...groups.map(id=>'ob11:'+selfId+':group:'+id),...friends.map(id=>'ob11:'+selfId+':private:'+id)];
  }

  static async load(path: string) {
    try {
      return new OneBot(settings.parse(JSON.parse(await readFile(path, 'utf8'))));
    } catch {
      throw new BridgeError('ONEBOT_CONFIG', 'Check endpoint, account and allowlists.');
    }
  }

  listen(receive:Receive, ready: () => void, signal: AbortSignal, recall?: Recall,diagnostic?:Diagnostic) {
    const token = process.env.ONEBOT_ACCESS_TOKEN;
    const socket = new WebSocket(this.config.url, {
      agent: qqAgent(this.config.url),
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      maxPayload: oneBotMaxPayload, handshakeTimeout: 10000, perMessageDeflate: false,
    });
    this.bind(socket, receive, () => socket.terminate(),recall,diagnostic);
    return new Promise<void>((resolve, reject) => {
      const stop = () => socket.terminate();
      let denied = false;
      socket.once('open', ready);
      socket.once('unexpected-response', (_, response) => {
        denied = response.statusCode === 401 || response.statusCode === 403;
        response.resume();
        stop();
      });
      socket.on('error', stop);
      socket.once('close', () => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) resolve();
        else if (denied) reject(new BridgeError('ONEBOT_AUTH', 'OneBot rejected the token.'));
        else reject(new BridgeError('ONEBOT_DISCONNECTED', 'OneBot disconnected.'));
      });
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  }

  async send(reply: Reply, signal: AbortSignal, recheck?:()=>void) {
    // Media is sent inline as base64. The peer may upload it before ACK.
    const timeoutMs = reply.segments.some(s=>s.type==='image'||s.type==='document'||s.type==='voice') ? 25_000 : 10_000;
    const route=reply.proactive ? undefined : this.routes.get(reply.groupId+'\0'+reply.replyToId);
    const request=encode(this.config,reply,route);
    try {
      const data=await this.request(request.action,request.params,signal,timeoutMs);
      const id=data?.message_id;
      return (Number.isSafeInteger(id)||(typeof id==='string'&&/^-?\d{1,20}$/.test(id)))?{id:String(id)}:undefined;
    } catch(error) {
      if (reply.segments[0]?.type==='document' && error instanceof ActionError && rejected(error.frame))
        throw new BridgeError('DOCUMENT_UPLOAD','OneBot rejected the document upload.');
      if (!reply.proactive && error instanceof ActionError && explicitReplyRejection(error.frame)) {
        signal.throwIfAborted();
        recheck?.();
        const fallback=encode(this.config,reply,route,true);
        let data;
        try { data=await this.request(fallback.action,fallback.params,signal,timeoutMs); }
        catch (retry) {
          if (retry instanceof ActionError)
            throw new BridgeError('ONEBOT_SEND','OneBot fallback send not confirmed.');
          throw retry;
        }
        const id=data?.message_id;
        return (Number.isSafeInteger(id)||(typeof id==='string'&&/^-?\d{1,20}$/.test(id)))?{id:String(id)}:undefined;
      }
      if(error instanceof BridgeError && error.code==='UNSUPPORTED_ACTION')
        throw new BridgeError('ONEBOT_SEND','OneBot send not confirmed.');
      throw error;
    }
  }
}
