import { BridgeError } from '../../shared/errors.js';
import type { OutputAdapter, Segment } from '../contracts.js';
import type { ReviewVerdict } from '../models/outbound.js';
import type { HarnessPorts } from '../ports.js';
import type { ToolPolicy } from '../tools.js';

type Ports=Pick<HarnessPorts,'output'|'models'|'onReview'|'canReply'|'gateOnly'>;
const exposed=/(?:\b(?:sk-[\w-]{20,}|gh[pousr]_[\w-]{24,}|github_pat_[\w-]{20,})|-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+[\w./+=-]{16,}|(?:access_token|api[_-]?key|app_secret|rkey)\s*[=:]\s*[\w./+=-]{12,})/i;

function outgoingText(segments:Segment[]) {
  return segments.map(s=>s.type==='text' ? s.text : s.type==='voice' ? s.transcript ?? '' :
    s.type==='image' && s.sticker ? '〔表情包描述〕'+s.sticker.description : '').join('');
}

async function review(ports:Ports, text:string, signal:AbortSignal):Promise<ReviewVerdict|'unavailable'> {
  // Never forward a recognizable raw credential to a second provider.
  if (exposed.test(text)) return 'credentials';
  if (text.includes('\uFFFD')) return 'garbled';
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
  let stop!:()=>void;
  const expired=new Promise<'unavailable'>(resolve=>{stop=()=>resolve('unavailable');});
  deadline.addEventListener('abort',stop,{once:true});
  try {
    if (!ports.models.roleReady('outbound')) return 'unavailable';
    return await Promise.race([ports.models.checkOutbound(text,deadline),expired]);
  } catch {
    return 'unavailable';
  } finally {
    deadline.removeEventListener('abort',stop);
  }
}

// Every delivery path passes this boundary, including commands, receipts,
// repeat, timers and the transcript used by QQ's voice-to-text fallback.
export function reviewedOutput(policy:ToolPolicy, ports:Ports):OutputAdapter {
  return {
    async send(reply,signal,beforeDelivery) {
      signal.throwIfAborted();
      const text=policy.outboundReview ? outgoingText(reply.segments) : '';
      if (text.trim()) {
        const check=()=>{
          signal.throwIfAborted();
          if (ports.gateOnly?.(reply.groupId)!==undefined || !(ports.canReply?.(reply.groupId) ?? true))
            throw new BridgeError('QQ_DENIED','Delivery permission revoked.');
        };
        check();
        const outcome=await review(ports,text,signal);
        check();
        if (outcome!=='allow') {
          ports.onReview?.(outcome);
          if (outcome!=='unavailable') throw new BridgeError('OUTBOUND_BLOCKED','Outbound review rejected delivery.');
        }
      }
      beforeDelivery?.();
      return ports.output.send(reply,signal);
    },
  };
}
