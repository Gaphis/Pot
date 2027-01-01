import { inlineText } from '../../shared/reply-content.js';
import { untilAborted } from '../../shared/abort.js';
import { BridgeError } from '../../shared/errors.js';
import type { OutputAdapter, Segment } from '../contracts.js';
import type { ReviewVerdict } from '../models/outbound.js';
import type { HarnessPorts } from '../ports.js';
import type { ToolPolicy } from '../tools.js';
import { containsCredentials } from '../../shared/sensitive-text.js';

type Ports=Pick<HarnessPorts,'output'|'models'|'onReview'|'canReply'|'gateOnly'>;

function outgoingText(segments:Segment[]) {
  return segments.map(s=>inlineText(s) ?? (s.type==='voice' ? s.transcript ?? '' :
    s.type==='document' ? s.name+'\n'+s.data.toString('utf8') :
    s.type==='image' && s.sticker ? '〔表情包描述〕'+s.sticker.description : '')).join('');
}

async function review(ports:Ports, text:string, signal:AbortSignal, document:boolean):Promise<ReviewVerdict|'unavailable'> {
  // Never forward a recognizable raw credential to a second provider.
  if (containsCredentials(text)) return 'credentials';
  if (text.includes('\uFFFD')) return 'garbled';
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(document ? 20000 : 8000)]);
  try {
    if (!ports.models.roleReady('outbound')) return 'unavailable';
    return await untilAborted(deadline,()=>ports.models.checkOutbound(text,deadline,document));
  } catch {
    signal.throwIfAborted();
    return 'unavailable';
  }
}

// Every delivery path passes this boundary, including commands, receipts,
// repeat, timers and the transcript used by QQ's voice-to-text fallback.
export function reviewedOutput(policy:ToolPolicy, ports:Ports):OutputAdapter {
  return {
    supports:(group,kind)=>ports.output.supports?.(group,kind)??false,
    async send(reply,signal,beforeDelivery,commit) {
      signal.throwIfAborted();
      const text=policy.outboundReview && !reply.localReport ? outgoingText(reply.segments) : '';
      if (text.trim()) {
        const check=()=>{
          signal.throwIfAborted();
          if (ports.gateOnly?.(reply.groupId)!==undefined || !(ports.canReply?.(reply.groupId) ?? true))
            throw new BridgeError('QQ_DENIED','Delivery permission revoked.');
        };
        check();
        beforeDelivery?.();
        const outcome=await review(ports,text,signal,reply.segments.some(s=>s.type==='document'));
        check();
        if (outcome!=='allow') {
          ports.onReview?.(outcome);
          if (outcome!=='unavailable') throw new BridgeError('OUTBOUND_BLOCKED','Outbound review rejected delivery.');
        }
      }
      beforeDelivery?.();
      commit?.();
      return ports.output.send(reply,signal,beforeDelivery);
    },
  };
}
