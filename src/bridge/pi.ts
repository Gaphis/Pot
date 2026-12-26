import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Context, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import { gifInfo, imageLimit, readImage } from './image-file.js';
import { motionFrames } from './gif.js';
import { SearchSources } from './search.js';
import type { loadPiSettings } from './pi-settings.js';
import { agentRole,toolCallSchema,BridgeError,piTargetFor,type Completion,type Provider,type TokenUsage } from './protocol.js';
import { interruptedTransport, ProviderAttempt } from './provider-error.js';

// Pi normalizes omitted counters to zero. Look only for field presence, never retain stream data.
export function reportsCache(event: unknown) {
  if (!event || typeof event !== 'object') return false;
  const container = 'response' in event ? event.response : event;
  if (!container || typeof container !== 'object' || !('usage' in container)) return false;
  const usage = container.usage;
  if (!usage || typeof usage !== 'object') return false;
  if ('prompt_cache_hit_tokens' in usage && typeof usage.prompt_cache_hit_tokens === 'number') return true;
  if ('cached_tokens' in usage && typeof usage.cached_tokens === 'number') return true;
  const details = 'input_tokens_details' in usage ? usage.input_tokens_details :
    'prompt_tokens_details' in usage ? usage.prompt_tokens_details : undefined;
  return !!details && typeof details === 'object' && 'cached_tokens' in details && typeof details.cached_tokens === 'number';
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

function originalDetail(payload: unknown) {
  const body = payload as { messages?: { content: unknown }[] };
  const blocks = body.messages?.at(-1)?.content;
  const images = Array.isArray(blocks) ? blocks.filter(block => block.type === 'image_url') : [];
  if (!images.length) throw new Error('Missing original image.');
  for (const block of images) block.image_url.detail = 'original';
  return payload;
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
    const search = request.webSearch ? new SearchSources() : undefined;
    if (search && (request.role!=='web' || !chosen?.search || provider!=='openai-codex' ||
        request.imageSha256 || request.jsonObject)) {
      throw new BridgeError('DISABLED','Hosted search is restricted to the web agent.');
    }
    const reasoning=chosen?.reasoning??request.reasoning;
    const model = models.getModel(provider, request.model);
    if (!model) throw new BridgeError('UNKNOWN_MODEL', 'Model not found in the Pi catalog.');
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
    const vision = request.imageSha256 && request.role === 'vision';
    let context = contextFor(request,model);
    if (request.tools) {
      if (request.role !== 'main' || request.imageSha256 || request.jsonObject || request.webSearch)
        throw new BridgeError('DISABLED','Tools require an eligible Main chat turn.');
      context.tools = request.tools.map(tool => ({...tool, constrainedSampling:false}));
    }
    let samples: number | undefined;
    if (request.imageSha256) {
      const current = request.messages[0];
      if (!imageCache || (!native && (provider !== 'deepseek' || model.id !== 'deepseek-flash')) ||
          !model.input.includes('image') || request.messages.length !== 1 || current?.role !== 'user') {
        throw new BridgeError('IMAGE_DISABLED', 'Image processing requires an isolated recognition request.');
      }
      const files = Array.isArray(request.imageSha256) ? request.imageSha256 : [request.imageSha256];
      const images: { type:'image'; mimeType:string; data:string }[] = [];
      let total = 0;
      let text = current.content;
      for (const digest of files) {
        signal.throwIfAborted();
        const { bytes, mimeType } = await readImage(imageCache, digest, request.captionId);
        total += bytes.length;
        if (total > imageLimit) throw new BridgeError('IMAGE_LIMIT', 'Image batch too large.');
        images.push({ type:'image', mimeType, data:bytes.toString('base64') });
        // In an album, each block must correspond to exactly one source image.
        if (files.length === 1 && mimeType === 'image/gif' && (gifInfo(bytes)?.frames ?? 0) > 1) {
          const extra = await motionFrames(bytes,signal);
          if (extra.length) text += ' 第一张是原始 GIF，后面是同一动图按时间顺序的采样帧。重点说明前后变化、关键动作及可能表达的聊天语气，不要只讲第一帧或逐张罗列。';
          for (const frame of extra) images.push({type:'image', mimeType:'image/png', data:frame.toString('base64')});
        }
      }
      signal.throwIfAborted();
      samples = images.length;
      const question={type:'text' as const,text};
      if (vision) context = recognition.pop() ?? {messages:[]};
      context.systemPrompt = request.system;
      context.messages[0] = { role:'user', timestamp: Date.now(),
        content:provider==='openai-codex' && request.role==='detail' ? [...images,question] : [question,...images] };
    }
    const started = performance.now();
    let cacheReported = false;
    let declaredTools: string[] | undefined;
    let response;
    const attempt=new ProviderAttempt();
    try {
      response = await models.completeSimple(model, context, {
        // The host allocates a separate ID for each scope and role. Use SSE
        // for media and side tasks so they cannot displace a chat connection.
        sessionId:provider==='openai-codex'?request.sessionId:undefined,
        transport:provider==='openai-codex' && (request.imageSha256 ||
          (request.role!=='interest' && request.role!=='main'))?'sse':undefined,
        onPayload: request.tools && provider==='openai-codex' ? payload => {
          declaredTools = declarations(payload, request.tools!);
          return payload;
        } : search ? payload=>Object.assign(payload as object,{
          tools:[{type:'web_search',external_web_access:true}],
          include:['reasoning.encrypted_content','web_search_call.action.sources'],
          tool_choice:'auto',parallel_tool_calls:false,
        }) : request.imageSha256 && provider==='deepseek' ? originalDetail : request.jsonObject ? payload =>
          Object.assign(payload as object,{response_format:{type:'json_object'}}) : undefined,
        signal,
        maxTokens: request.maxTokens,
        maxRetries: 0,
        reasoning: level === 'off' ? undefined : level,
        onResponse: res => { attempt.observeResponse(res);progress?.(); },
        onProviderStreamEvent: event => {
          attempt.observeStream(event);
          cacheReported ||= reportsCache(event);
          search?.capture(event);
          progress?.();
        },
      });
    } catch(error) {
      if(signal.aborted){
        const reason=signal.reason;
        const code=reason instanceof BridgeError ? reason.code : 'CANCELLED';
        const kind=code==='TIMEOUT' ? 'timeout' : 'interrupted';
        throw new BridgeError(code,reason instanceof BridgeError ? reason.message : 'Request aborted.',undefined,
          interruptedTransport(kind));
      }
      if(error instanceof BridgeError)throw error;
      throw attempt.failure({provider,stopReason:'error',error});
    } finally {
      if (request.imageSha256) {
        const turn = context.messages[0];
        if (turn?.role === 'user') turn.content = request.messages[0]!.content;
        if (vision) recognition.push(context);
      }
    }
    const { input, output, cacheRead, cacheWrite, totalTokens } = response.usage;
    const usage: TokenUsage | undefined = input + output + cacheRead + cacheWrite + totalTokens > 0
      ? { input, output, cacheRead, cacheWrite, totalTokens: totalTokens || input + output + cacheRead + cacheWrite,
        cacheReported: cacheReported || cacheRead > 0 || cacheWrite > 0 }
      : undefined;
    if (signal.aborted) {
      const reason = signal.reason;
      const code=reason instanceof BridgeError ? reason.code : 'CANCELLED';
      throw new BridgeError(code,reason instanceof BridgeError ? reason.message : 'Request aborted.',usage,
        interruptedTransport(code==='TIMEOUT' ? 'timeout' : 'interrupted'));
    }
    const textBlocks = response.content.filter(block => block.type === 'text');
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
        const companion=textBlocks.filter(block=>!/"phase"\s*:\s*"commentary"/.test(block.textSignature ?? ''))
          .map(block=>block.text).join('').trim();
        if (companion && companion.length<=256) parsed.data.accompanyingText=companion;
        return {provider,model:model.id,reasoning:levelName(level),stopReason:'toolUse',
          toolCall:parsed.data,usage,declaredTools,durationMs:Math.round(performance.now()-started)};
      }
    }
    if (response.stopReason !== 'stop' && response.stopReason !== 'length') {
      // Provider errors may contain headers, request bodies or credentials.
      throw attempt.failure({provider,stopReason:response.stopReason,errorMessage:response.errorMessage,usage,
        output:response.content.length>0});
    }
    const text=textBlocks.map(block=>block.text).join('');
    if (request.role==='interest' && !text.trim() && (response.stopReason==='length' || output>=request.maxTokens))
      throw new BridgeError('INCOMPLETE', 'Gate output budget exhausted before the decision.', usage);
    if (!text) throw new BridgeError('EMPTY_RESPONSE', 'No text returned.', usage);
    return {
      provider, model: model.id, reasoning: levelName(level), text,
      stopReason: response.stopReason,
      usage, samples, declaredTools, ...(search ? {sources:search.results(usage)} : {}),
      durationMs: Math.round(performance.now() - started),
    };
  }

  return { list, complete };
}
