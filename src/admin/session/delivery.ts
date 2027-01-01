import { prepareDelivery } from '../../harness/content/outgoing.js';
import { inlineText } from '../../shared/reply-content.js';
import { channelFor, type OutputAdapter } from '../../shared/channel.js';
import { BridgeError } from '../../shared/errors.js';
import type { GroupArchive } from '../../harness/group-archive.js';
import { gateLabel, type AdminEvents } from '../events.js';
import type { SessionMedia } from './media.js';

interface DeliveryOptions {
  content?:import('../../harness/content/registry.js').ContentRegistry;
  adapter: () => OutputAdapter | undefined;
  canReply: (group:string) => boolean;
  archive: Pick<GroupArchive,'sent'>;
  media: Pick<SessionMedia,'remember'>;
  events: AdminEvents;
  official: boolean;
  managed: boolean;
}

// Resolve the live adapter at send time. After reconnect, a stale receipt
// must never be written into the replacement session.
export function sessionDelivery(options:DeliveryOptions):OutputAdapter {
  const {adapter,canReply,archive,media,events,official,managed}=options;
  return {
    supports:(group,kind)=>!!adapter()?.supports?.(group,kind) &&
      (kind!=='image' || !options.content || !!options.content.sender('image')),
    async send(reply,signal,recheck) {
      const transport = adapter();
      if (!transport || signal.aborted || !canReply(reply.groupId))
        throw new BridgeError('QQ_DENIED', 'Reply no longer permitted.');
      events.counts.replies++;
      events.changed();
      let delivered;
      let voiceFallback = false;
      try {
        if (options.content && reply.segments.some(s=>'data' in s)) {
          const output=await prepareDelivery(options.content,reply,signal,()=>{
            if (adapter()!==transport || !canReply(reply.groupId)) throw new BridgeError('QQ_DENIED','Delivery revoked.');
            recheck?.();
          });
          output.guard();
          delivered=await transport.send(output.reply,signal,output.guard);
        } else delivered = await transport.send(reply, signal,recheck);
      } catch (error) {
        const audio = reply.segments[0];
        // These failures happen before /messages. A missing or ambiguous
        // final QQ receipt must never result in a second delivery.
        if (!official || !channelFor(reply.groupId).voice || audio?.type !== 'voice' || !audio.transcript || signal.aborted ||
            !canReply(reply.groupId) || adapter() !== transport ||
            !(error instanceof BridgeError) || !['QQ_VOICE_FORMAT','QQ_VOICE_UPLOAD'].includes(error.code)) throw error;
        events.record('log','note',gateLabel(reply.groupId) + ' · 语音转文字回复 · ' + error.code);
        voiceFallback = true;
        reply = {...reply,segments:[{type:'text',text:audio.transcript}]};
        recheck?.();
        delivered = await transport.send(reply,signal,recheck);
      }
      const receipt = !reply.localReport && adapter() === transport
        ? archive.sent(reply, delivered) : delivered;
      if (!reply.localReport && official && receipt?.reference && !receipt.modelHidden && !signal.aborted && adapter()===transport) {
        await media.remember(reply, receipt, () => !signal.aborted && adapter()===transport && canReply(reply.groupId));
      }
      events.counts.sent++;
      const text = reply.segments.map(seg => inlineText(seg) ?? (
        seg.type === 'voice' ? seg.transcript ?? '〔语音〕' : seg.type==='image' && seg.sticker ? '〔表情包〕' : '〔附件〕')).join(' ');
      const action = reply.repeat ? '自动复读' : reply.segments.some(s=>s.type==='voice') ? '已发送语音' : '已发送';
      const delivery=reply.repeat ? 'repeat' : reply.acknowledgement ? 'receipt' : 'result';
      events.record('live', 'bot', text, managed ? action + ' · ' + gateLabel(reply.groupId) : action,
        undefined,undefined,{delivery});
      return voiceFallback && receipt ? {...receipt,voiceFallback:true as const} : receipt;
    },
  };
}
