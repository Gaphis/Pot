import { withSpeech } from './pi-speech.js';
import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Context, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import { encodeImages } from './pi-vision.js';
import { reportsCache,reportedReasoning } from './provider-usage.js';
import { searchAdapter } from './search.js';
import type { loadPiSettings } from './pi-settings.js';
import { agentRole,toolCallSchema,BridgeError,piTargetFor,type Completion,type Provider,type TokenUsage } from '../../../../bridge/protocol.js';
import { interruptedTransport, ProviderAttempt } from './provider-error.js';
import { untilAborted } from '../../../../shared/abort.js';
import { defaultConnectionTimeoutMs } from '../../../../shared/model-contract.js';

// A Responses completion can include status messages and a final answer.
// Only SDK metadata identifies phases. Never guess from the text or try to
// salvage malformed JSON by extracting a substring.
function answerText(blocks:readonly {text:string;textSignature?:string}[]) {
  const legacy:string[]=[],final:string[]=[];
  for (const block of blocks) {
    let phase:unknown;
    if (block.textSignature?.startsWith('{')) {
      try {
        const signature=JSON.parse(block.textSignature);
        if (signature?.v===1) phase=signature.phase;
      } catch { /* Older signatures may contain an arbitrary item ID. */ }
    }
    if (phase==='final_answer') final.push(block.text);
    else if (phase!=='commentary') legacy.push(block.text);
  }
  return (final.length ? final : legacy).join('');
}

function levelName(level: ModelThinkingLevel) {
  return level === 'off' ? 'none' : level;
}

// Codex can declare tools in the request or a developer message.
// Report only declared names from this turn, never provider payloads.
function declarations(payload: unknown, tools: NonNullable<Completion['tools']>) {
  const request = payload as {tools?: unknown; input?:unknown};
  const names = new Set<string>();
  const collect = (items: unknown) => {
    if (Array.isArray(items)) for (const item of items) {
      if (item?.type === 'function') names.add(item.name);
    }
  };
  collect(request?.tools);
  if (Array.isArray(request?.input)) for (const item of request.input) {
    if (item?.type === 'additional_tools' && item.role === 'developer') collect(item.tools);
  }
  return tools.map(t => t.name).filter(name => names.has(name));
}

function contextFor(request: Completion, model: Model<string>): Context {
  const timestamp = Date.now();
  return {
    systemPrompt: request.system,
    messages: request.messages.map(({ role, content }) => {
      if (role === 'user') return { role, content, timestamp };
      // Pi requires model metadata for replayed assistant text. Historical usage is unknown.
      return {
        role, timestamp, api: model.api, provider: model.provider, model: model.id,
        content: [{ type: 'text', text: content }],
        stopReason: 'stop',
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
    }),
  };
}

function legacyModels(){
  const models=createModels();
  models.setProvider(deepseekProvider());
  models.setProvider(openaiProvider());
  return models;
}

export function createPi(enabled: { deepseek: boolean; openai: boolean }, imageCache?: string,
    native?:Awaited<ReturnType<typeof loadPiSettings>>) {
  // Concurrent recognition calls must never overwrite each other's image blocks.
  const recognition: Context[] = [];
  const models = native?.runtime ?? legacyModels();

  function list(provider: Provider) {
    if(native && !agentRole.options.some(role=>piTargetFor(native.selection,role).provider===provider))return [];
    return models.getModels(provider).map(model => ({
      id: model.id,
      reasoning: getSupportedThinkingLevels(model).map(levelName),
    }));
  }

  async function complete(request: Completion, signal: AbortSignal, progress?:()=>void) {
    const {provider}=request;
    const chosen=native && piTargetFor(native.selection,request.role??'main');
    const reasoning=chosen?.reasoning??request.reasoning;
    const model = models.getModel(provider, request.model);
    if (!model) throw new BridgeError('UNKNOWN_MODEL', 'Model not found in the Pi catalog.');
    const adapter=request.webSearch ? searchAdapter(model) : undefined;
    const search=adapter?.mode==='hosted' ? adapter.create() : undefined;
    if (request.webSearch && (!search || request.role!=='web' || !chosen?.search || request.imageSha256 || request.jsonObject))
      throw new BridgeError('DISABLED','Hosted search is restricted to the web agent.');
    if(chosen){
      if(provider!==chosen.provider || model.id!==chosen.model)
        throw new BridgeError('DISABLED','Use the Pi model selected for this role.');
      if(!chosen.ready)throw new BridgeError('NO_KEY','Sign in with Pi.');
    }
    const levels = getSupportedThinkingLevels(model);
    const level = reasoning === 'none' ? 'off' : reasoning ?? levels[0];
    if (!level || !levels.includes(level)) {
      throw new BridgeError('UNSUPPORTED_REASONING', 'Unsupported reasoning level for this model.');
    }
    if(!chosen){
      if ((provider!=='deepseek' && provider!=='openai') || !enabled[provider])
        throw new BridgeError('DISABLED', 'Provider disabled at startup.');
      const key = provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY';
      if (!process.env[key]?.trim()) throw new BridgeError('NO_KEY', 'Missing ' + key + '.');
    }
    if (request.jsonObject && (provider !== 'deepseek' || request.imageSha256)) {
      throw new BridgeError('INVALID_REQUEST','JSON mode requires a DeepSeek text request.');
    }
    // A caption or detailed inspection must never overwrite the recognition
    // prompt, nor install a multimodal request in a chat socket's history.
    const speech=withSpeech(request,model,!!native);
    const vision = request.imageSha256 && request.role === 'vision';
    let context = contextFor(request,model);
    let tailTools = false;
    if (request.taskSteps?.length) {
      if (request.role!=='task') throw new BridgeError('DISABLED','Task replay is isolated.');
      for (const step of request.taskSteps) {
        const timestamp=Date.now();
        context.messages.push({
          role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp,stopReason:'toolUse',
          content:[{type:'toolCall',id:step.id,name:step.name,arguments:step.arguments}],
          usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
            cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
        },{
          role:'toolResult',toolCallId:step.id,toolName:step.name,isError:step.isError,
          content:[{type:'text',text:step.text}],timestamp,
        });
      }
    }
    if (request.tools) {
      if ((request.role !== 'main' && request.role !== 'task') || request.imageSha256 || request.jsonObject || request.webSearch)
        throw new BridgeError('DISABLED','Tools require an eligible Main or TaskAgent turn.');
      const tools = request.tools.map(tool => ({...tool, constrainedSampling:false as const}));
      // Segmented Codex turns replay only user history. Declare the *current*
      // whitelist after those immutable blocks, just before the live question.
      // No past declarations, stale permissions or tool results are replayed.
      const compat=model.compat;
      if (provider==='openai-codex' && compat && 'supportsAdditionalTools' in compat &&
          compat.supportsAdditionalTools && compat.supportsMidConvoSystemMessages &&
          request.messages.length>1 && request.messages.every(m=>m.role==='user')) {
        context.messages.splice(-1,0,{role:'system',content:'',toolsAdded:tools,timestamp:0});
        tailTools=true;
      } else context.tools=tools;
    }
    const encoded=request.imageSha256 ? await encodeImages(request,model,!!native,imageCache,signal) : undefined;
    const samples=encoded?.samples;
    if (encoded) {
      signal.throwIfAborted();
      if (vision) context = recognition.pop() ?? {messages:[]};
      context.systemPrompt = request.system;
      context.messages[0] = {role:'user',timestamp:Date.now(),content:encoded.content};
    }
    const started = performance.now();
    let cacheReported = false;
    let reportedReasoningTokens:number|undefined;
    let declaredTools: string[] | undefined;
    let response;
    const attempt=new ProviderAttempt();
    const connection=new AbortController();
    const connectionTimer=setTimeout(()=>connection.abort(new BridgeError('TIMEOUT','Connection timed out.',undefined,
      interruptedTransport('timeout'))),request.connectionTimeoutMs??defaultConnectionTimeoutMs);
    const requestSignal=AbortSignal.any([signal,connection.signal]);
    const received=()=>{
      clearTimeout(connectionTimer);
      progress?.();
    };
    try {
      response = await untilAborted(connection.signal,()=>models.completeSimple(model, context, {
        // The host allocates a separate ID for each scope and role. Use SSE
        // for media and side tasks so they cannot displace a chat connection.
        sessionId:provider==='openai-codex'?request.sessionId:undefined,
        transport:provider==='openai-codex' && (request.imageSha256 ||
          (request.role!=='interest' && request.role!=='main'))?'sse':undefined,
        onPayload: speech ?? (request.tools && provider==='openai-codex' ? payload => {
          declaredTools = declarations(payload, request.tools!);
          return payload;
        } : search ? payload=>search.payload(payload) : encoded ? encoded.payload : request.jsonObject ? payload =>
          Object.assign(payload as object,{response_format:{type:'json_object'}}) : undefined),
        signal:requestSignal,
        maxTokens: request.maxTokens,
        maxRetries: 0,
        reasoning: level === 'off' ? undefined : level,
        onResponse: res => { attempt.observeResponse(res);received(); },
        onProviderStreamEvent: event => {
          attempt.observeStream(event);
          cacheReported ||= reportsCache(event);
          reportedReasoningTokens=reportedReasoning(event) ?? reportedReasoningTokens;
          search?.capture(event);
          received();
        },
      }));
    } catch(error) {
      if(requestSignal.aborted){
        const reason=requestSignal.reason;
        const code=reason instanceof BridgeError ? reason.code : 'CANCELLED';
        const kind=code==='TIMEOUT' ? 'timeout' : 'interrupted';
        throw new BridgeError(code,reason instanceof BridgeError ? reason.message : 'Request aborted.',attempt.reportedUsage,
          interruptedTransport(kind));
      }
      if(error instanceof BridgeError) {
        if (!error.usage && attempt.reportedUsage)
          throw new BridgeError(error.code,error.message,attempt.reportedUsage,error.transport);
        throw error;
      }
      throw attempt.failure({provider,stopReason:'error',error});
    } finally {
      clearTimeout(connectionTimer);
      if (request.imageSha256) {
        const turn = context.messages[0];
        if (turn?.role === 'user') turn.content = request.messages[0]!.content;
        if (vision) recognition.push(context);
      }
    }
    const { input, output, cacheRead, cacheWrite, totalTokens, reasoning:reasoningUsed } = response.usage;
    const reasoningTokens=reportedReasoningTokens ?? (reasoningUsed || undefined);
    const usage: TokenUsage | undefined = input + output + cacheRead + cacheWrite + totalTokens > 0
      ? { input, output, cacheRead, cacheWrite,
        ...(reasoningTokens!==undefined && Number.isSafeInteger(reasoningTokens) && reasoningTokens>=0 &&
          reasoningTokens<=output && {reasoningTokens}),
        totalTokens: totalTokens || input + output + cacheRead + cacheWrite,
        cacheReported: cacheReported || cacheRead > 0 || cacheWrite > 0 }
      : attempt.reportedUsage;
    if (requestSignal.aborted) {
      const reason = requestSignal.reason;
      const code=reason instanceof BridgeError ? reason.code : 'CANCELLED';
      throw new BridgeError(code,reason instanceof BridgeError ? reason.message : 'Request aborted.',usage,
        interruptedTransport(code==='TIMEOUT' ? 'timeout' : 'interrupted'));
    }
    const text=answerText(response.content.filter(block=>block.type==='text'));
    if (response.stopReason === 'toolUse' || response.stopReason === 'stop') {
      const calls = response.content.filter(block => block.type === 'toolCall');
      if (calls.length || response.stopReason === 'toolUse') {
        const [call] = calls;
        const parsed = toolCallSchema.safeParse({name:call?.name, arguments:call?.arguments});
        if (calls.length !== 1 || call?.argumentsError || !parsed.success ||
            !request.tools?.some(t => t.name === parsed.data.name))
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool call.',usage);
        // Codex can emit progress messages before a call. Only visible
        // answer text is eligible for a tool's optional caption.
        const companion=text.trim();
        if (companion && companion.length<=256) parsed.data.accompanyingText=companion;
        return {provider,model:model.id,reasoning:levelName(level),stopReason:'toolUse',
          toolCall:parsed.data,...(request.role==='task' && {callId:call!.id}),usage,declaredTools,...(tailTools && {tailTools}),durationMs:Math.round(performance.now()-started)};
      }
    }
    if (response.stopReason !== 'stop' && response.stopReason !== 'length') {
      // Provider errors may contain headers, request bodies or credentials.
      throw attempt.failure({provider,stopReason:response.stopReason,errorMessage:response.errorMessage,usage,
        output:response.content.length>0});
    }
    if (request.role==='interest' && !text.trim() && (response.stopReason==='length' || output>=request.maxTokens))
      throw new BridgeError('INCOMPLETE', 'Gate output budget exhausted before the decision.', usage);
    if (!text) throw new BridgeError('EMPTY_RESPONSE', 'No text returned.', usage);
    return {
      provider, model: model.id, reasoning: levelName(level), text,
      stopReason: response.stopReason,
      usage, samples, declaredTools, ...(tailTools && {tailTools}), ...(search ? {sources:search.results(usage)} : {}),
      durationMs: Math.round(performance.now() - started),
    };
  }

  return { list, complete };
}
