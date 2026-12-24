import { mediaMaxAge } from '../bridge/protocol.js';
import type { Message } from './contracts.js';

// Start the clock once at local admission. Caption refreshes, reads and
// admission to a second model timeline must not extend an attachment's life.
const deadlines = new WeakMap<Message, number>();
export function mediaDeadline(message: Message) {
  if (message.isSelf || !message.attachments?.length) return;
  let until = deadlines.get(message);
  if (until === undefined) {
    until = Date.now() + mediaMaxAge;
    deadlines.set(message, until);
  }
  if (until <= Date.now()) {
    message.attachments = [];
    return;
  }
  return until;
}
