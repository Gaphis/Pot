import { BridgeSupervisor } from './supervisor.js';
import { z } from 'zod';
import { agentRole,bridgeSelection,targetFor,type BridgeSelection } from '../shared/model-contract.js';
import { BridgeError } from '../shared/errors.js';
import type { ModelRequest, ModelResult } from '../shared/bridge-contract.js';
import type { ModelTarget } from '../shared/model-contract.js';
import { toolCallSchema } from '../shared/tool-contract.js';
import type { ModelBridge } from '../shared/bridge-contract.js';

// Standard JSONL client for text and function calling. More capable
// plugins can specialize the codec without changing recovery or routing.
export class JsonlBridge extends BridgeSupervisor<BridgeSelection> implements ModelBridge {
  protected readonly enabled=new Set<string>();

  protected handshake():Promise<BridgeSelection|undefined> { return this.selection(); }

  async selection(timeoutMs=this.connectionTimeoutMs) {
    this.connectionTimeoutMs=timeoutMs;
    const worker = this.worker;
    const timeout=AbortSignal.timeout(timeoutMs);
    const result=await this.exchange('selection',undefined,timeout,timeoutMs,
      data=>bridgeSelection.parse(data)).catch(error => {
        // An invalid startup handshake can leave a live but unusable process.
        if (!worker.pending.size && !(error instanceof BridgeError && error.code === 'BUSY')) worker.child.kill('SIGKILL');
        if (timeout.aborted) throw new BridgeError('TIMEOUT','Selection timed out.');
        throw error;
      });
    this.enabled.clear();
    for(const role of agentRole.options){
      const target=targetFor(result,role);
      if(target.ready)this.enabled.add(target.provider);
    }
    return result;
  }

  async listModels(provider:ModelTarget['provider'],signal:AbortSignal) {
    if (!this.enabled.has(provider)) return [];
    return this.exchange('models',{provider},signal,5000,result=>
      z.array(z.object({id:z.string().min(1).max(200)})).parse(result).map(m=>m.id));
  }

  async complete(request:ModelRequest, target:ModelTarget):Promise<ModelResult> {
    const {signal,timeoutMs,role,content,system,tools,taskSteps,cacheSessionId}=request;
    if (request.imageSha256 || request.audioPcm || request.drawing || request.webSearch)
      throw new BridgeError('DISABLED','Unsupported bridge input.');
    const {model,provider,maxTokens,reasoning}=target;
    const params={model,provider,maxTokens,reasoning,role,system,tools,taskSteps,sessionId:cacheSessionId,
      messages:[{role:'user',content}],timeoutMs};
    return this.exchange('complete',params,signal,timeoutMs,(result,usage)=>{
      if (result.stopReason==='toolUse') {
        const call=toolCallSchema.safeParse(result.toolCall);
        if (!call.success || result.text!==undefined || !tools?.some(t=>t.name===call.data.name))
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool call.',usage);
        return {text:'',toolCall:call.data,usage,...(typeof result.callId==='string' && {callId:result.callId})};
      }
      if (result.stopReason==='length') throw new BridgeError('INCOMPLETE','Truncated completion.',usage);
      if (result.stopReason!=='stop' || result.toolCall!==undefined || typeof result.text!=='string')
        throw new BridgeError('PROTOCOL_ERROR','Invalid completion.',usage);
      return {text:result.text,usage};
    },request.onProgress);
  }
}
