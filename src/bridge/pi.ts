import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Context, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import { gifInfo, imageLimit, readImage } from './image-file.js';
import { motionFrames } from './gif.js';
import { SearchSources } from './search.js';
import {voiceArgs,voiceDefinition} from '../harness/voice-tool.js';
import {scheduleDefinitions,scheduleTool} from '../harness/timing.js';
import type { loadPiSettings } from './pi-settings.js';
import { agentRole,BridgeError,piTargetFor,type Completion,type Provider,type TokenUsage } from './protocol.js';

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

// Codex can place tool declarations either at the top level or in an
// additional_tools developer item. Retain only a boolean, never the payload.
function hasVoiceTool(payload: unknown) {
  const request = payload as {tools?: unknown; input?:unknown};
  const includesVoice = (tools: unknown) => Array.isArray(tools) &&
    tools.some(t => t?.type === 'function' && t.name === voiceDefinition.name);
  return includesVoice(request?.tools) || (Array.isArray(request?.input) && request.input.some(item =>
    item?.type === 'additional_tools' && item.role === 'developer' && includesVoice(item.tools)));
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
    if(request.scheduleTools || request.voiceTool){
      const restrictedPhase=request.scheduleTools && request.scheduleTools!=='initial';
      if(request.role!=='main'||request.imageSha256||request.jsonObject||request.webSearch||
          (request.voiceTool && restrictedPhase)){
        throw new BridgeError('DISABLED','Tools require an eligible Main chat turn.');
      }
      context.tools=[
        ...(request.scheduleTools ? scheduleDefinitions(request.scheduleTools) : []),
        ...(request.voiceTool ? [voiceDefinition] : []),
      ];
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
    let status: number | undefined;
    let cacheReported = false;
    let voiceDeclared: boolean | undefined;
    let response;
    try {
      response = await models.completeSimple(model, context, {
        // The host allocates a separate ID for each scope and role. Use SSE
        // for media and side tasks so they cannot displace a chat connection.
        sessionId:provider==='openai-codex'?request.sessionId:undefined,
        transport:provider==='openai-codex' && (request.imageSha256 ||
          (request.role!=='interest' && request.role!=='main'))?'sse':undefined,
        onPayload: request.voiceTool && provider==='openai-codex' ? payload => {
          voiceDeclared = hasVoiceTool(payload);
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
        onResponse: res => { status = res.status; progress?.(); },
        onProviderStreamEvent: event => {
          cacheReported ||= reportsCache(event);
          search?.capture(event);
          progress?.();
        },
      });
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
      throw new BridgeError(reason instanceof BridgeError ? reason.code : 'CANCELLED', 'Request aborted.', usage);
    }
    if((request.scheduleTools || request.voiceTool) && (response.stopReason==='toolUse'||response.stopReason==='stop')){
      const calls=response.content.filter(block=>block.type==='toolCall');
      if(calls.length || response.stopReason==='toolUse'){
        const call=calls[0];
        if(calls.length!==1 || !call || call.argumentsError || !context.tools?.some(t=>t.name===call.name)
            || !call.arguments || Object.hasOwn(call.arguments,'action')){
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool call.',usage);
        }
        if(call.name===voiceDefinition.name){
          const args=voiceArgs.safeParse(call.arguments);
          if(!args.success)throw new BridgeError('INVALID_MAIN_SCHEMA','Invalid voice arguments.',usage);
          // Only the host can synthesize and deliver, after checking permissions.
          return {provider,model:model.id,reasoning:levelName(level),stopReason:'stop',usage,voiceDeclared,
            text:JSON.stringify({voice:true,text:args.data.text}),durationMs:Math.round(performance.now()-started)};
        }
        const parsed=scheduleTool.safeParse({...call.arguments,action:call.name.slice('schedule_'.length)});
        if(!parsed.success)throw new BridgeError('INVALID_MAIN_SCHEMA','Invalid scheduling arguments.',usage);
        return {provider,model:model.id,reasoning:levelName(level),stopReason:'stop',usage,voiceDeclared,
          text:JSON.stringify({schedule:parsed.data}),durationMs:Math.round(performance.now()-started)};
      }
    }
    if (response.stopReason !== 'stop' && response.stopReason !== 'length') {
      // Provider errors may contain headers, request bodies or credentials.
      if (status === 402 && provider === 'deepseek') {
        throw new BridgeError('INSUFFICIENT_BALANCE', 'DeepSeek balance exhausted (HTTP 402).', usage);
      }
      if (status === 401) throw new BridgeError('AUTH_FAILED', 'Authentication failed (HTTP 401).', usage);
      if (status === 429) throw new BridgeError('RATE_LIMITED', 'Rate limit reached (HTTP 429).', usage);
      const hint = status ? ` (HTTP ${status})` : '';
      throw new BridgeError('PROVIDER_ERROR', `Pi returned ${response.stopReason}${hint}.`, usage);
    }
    const text = response.content.filter(block => block.type === 'text').map(block => block.text).join('');
    if (!text) throw new BridgeError('EMPTY_RESPONSE', 'No text returned.', usage);
    return {
      provider, model: model.id, reasoning: levelName(level), text,
      stopReason: response.stopReason,
      usage, samples, ...(voiceDeclared !== undefined && {voiceDeclared}), ...(search ? {sources:search.results(usage)} : {}),
      durationMs: Math.round(performance.now() - started),
    };
  }

  return { list, complete };
}
