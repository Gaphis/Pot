import type { Message, Config } from '../../harness/contracts.js';
import type { HarnessPorts } from '../../harness/ports.js';
import { reviewedOutput } from '../../harness/chat/outbound.js';
import { passiveUntil } from '../../harness/qq-reply.js';
import { gateLabel, type AdminEvents } from '../events.js';

type Delivery = Pick<HarnessPorts,'models'|'output'|'onReview'> & {
  canReply: (group: string) => boolean;
  recalled: (group: string, id: string) => boolean;
  events: AdminEvents;
};

// Keep the cooldown across a transient transport reconnect. This path can
// only deliver fixed text, never an earlier inference or a model diagnostic.
export class ModelNotices {
  private readonly next = new Map<string,number>();

  forSession(config: Config, delivery: Delivery) {
    const output=reviewedOutput(config.tools, delivery);
    return async (message: Message, signal: AbortSignal, reason?:'gate-output') => {
      const {groupId,id}=message;
      const expires=passiveUntil(groupId,message.timestamp) ?? Infinity;
      const eligible=()=>!signal.aborted && delivery.canReply(groupId) &&
        Date.now()<expires && !delivery.recalled(groupId,id);
      if (message.isSelf || (this.next.get(groupId) ?? 0)>Date.now() || !eligible() ||
          config.participation?.quiet.some(phrase=>message.text.includes(phrase))) return;

      // Reserve before awaiting review. A lost receipt must not prompt a resend.
      this.next.delete(groupId);
      this.next.set(groupId,Date.now()+60_000);
      if (this.next.size>1024) this.next.delete(this.next.keys().next().value!);
      try {
        await output.send({
          groupId,replyToId:id,sourceIds:[id],segments:[{type:'text',text:reason==='gate-output' ? '这条没处理好，稍后再试吧' : '模型暂时不可用，稍后再试吧'}],
        },signal,()=>{
          if (!eligible()) throw new Error('Notice no longer permitted.');
        });
      } catch {
        if (eligible()) delivery.events.record('log','error',
          gateLabel(groupId)+' · 模型异常提示未确认送达，不重发。');
      }
    };
  }
}
