import { usageSchema,type TokenUsage } from '../../../../shared/errors.js';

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

// Pi normalizes absent counters to zero on some Responses providers.
export function reportedReasoning(event:unknown) {
  if (!event || typeof event!=='object') return;
  const container='response' in event ? event.response : event;
  if (!container || typeof container!=='object' || !('usage' in container)) return;
  const usage=container.usage;
  if (!usage || typeof usage!=='object') return;
  const details='output_tokens_details' in usage ? usage.output_tokens_details :
    'completion_tokens_details' in usage ? usage.completion_tokens_details : undefined;
  if (details && typeof details==='object' && 'reasoning_tokens' in details &&
      typeof details.reasoning_tokens==='number') return details.reasoning_tokens;
}

// A failed Responses event can carry usage even when the SDK returns its
// zero-filled error message. Read only counters and keep the latest snapshot.
export function reportedUsage(event:unknown):TokenUsage|undefined {
  const frame=event as {response?:{usage?:unknown};usage?:unknown}|null;
  const raw=frame?.response?.usage??frame?.usage;
  if (!raw || typeof raw!=='object') return;
  const counters=raw as Record<string,unknown>;
  const input=counters.input_tokens??counters.prompt_tokens;
  const output=counters.output_tokens??counters.completion_tokens;
  if (typeof input!=='number' || typeof output!=='number') return;
  const details=(counters.input_tokens_details??counters.prompt_tokens_details) as
    {cached_tokens?:number;cache_write_tokens?:number}|undefined;
  const cacheRead=counters.prompt_cache_hit_tokens??counters.cached_tokens??details?.cached_tokens??0;
  const cacheWrite=details?.cache_write_tokens??0;
  if (typeof cacheRead!=='number' || typeof cacheWrite!=='number') return;
  const reasoning=reportedReasoning(event);
  return usageSchema.safeParse({
    input:input-cacheRead-cacheWrite,output,cacheRead,cacheWrite,
    totalTokens:counters.total_tokens??input+output,cacheReported:reportsCache(event)||cacheWrite>0,
    ...(reasoning!==undefined && reasoning<=output && {reasoningTokens:reasoning}),
  }).data;
}
