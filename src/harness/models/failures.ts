import { BridgeError } from '../../shared/errors.js';
import type { ModelRequest } from '../contracts.js';

const unavailable = new Set([
  'DISABLED', 'NO_KEY', 'AUTH_FAILED', 'INSUFFICIENT_BALANCE', 'UNKNOWN_MODEL',
  'BRIDGE_EXIT', 'BUSY', 'NETWORK_ERROR', 'PROVIDER_ERROR', 'RATE_LIMITED', 'TIMEOUT',
]);

// Only a failed inference may use this classification. An adapter or tool
// failure is never evidence that it is safe to send a second message.
export function isModelUnavailable(error: unknown): boolean {
  if (!(error instanceof BridgeError) || !unavailable.has(error.code)) return false;
  if (error.transport?.kind==='rejected') return [403,404].includes(error.transport.status ?? 0);
  return true;
}

export function connectionDelay(
  error:unknown, request:ModelRequest, retries:number, limit:number,
):number | undefined {
  if (!(error instanceof BridgeError) || retries>=limit ||
      request.role==='outbound' || request.role==='mention' || request.webSearch ||
      request.signal.aborted || error.usage) return;
  const detail=error.transport;
  // BUSY is a local admission failure. A lost bridge or a caller timeout
  // cannot tell us whether the provider already accepted an inference.
  if (error.code!=='BUSY' && !(detail?.retryable &&
      ['network','overload','rate_limit'].includes(detail.kind) &&
      ['NETWORK_ERROR','PROVIDER_ERROR','RATE_LIMITED'].includes(error.code))) return;
  const minimum=detail?.retryAfterMs ?? 0;
  if (minimum>5000) return;
  const base=error.code==='BUSY' ? 150 : detail?.kind==='rate_limit' ? 1000 : 400;
  return Math.max(minimum,Math.round(base*2**retries*(1+Math.random()*0.25)));
}
