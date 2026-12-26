import { channelFor } from '../../shared/channel.js';
import type { Message } from '../contracts.js';
import { isModelUnavailable } from '../models/failures.js';
import type { HarnessPorts } from '../ports.js';

type Notify=HarnessPorts['notifyModelUnavailable'];

export function addressed(triggers:readonly Message[],reason?:string) {
  return reason==='直接请求' || triggers.some(message=>
    message.explicit || message.mentionedBot || channelFor(message.groupId).scopeKind==='private');
}

// Notification is a separate, host-owned fixed message. Its own permission,
// rate and withdrawal checks happen at call time. Never let a failed hint
// replace the original model error recorded by Scheduler.
export async function notifyUnavailable(notify:Notify,message:Message,error:unknown,
    signal:AbortSignal,required:boolean) {
  if(!notify||!required||signal.aborted||!isModelUnavailable(error))return;
  try{await notify(message,signal);}catch{/* Preserve the inference failure. */}
}
