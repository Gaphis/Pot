import { BridgeError } from '../../shared/errors.js';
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
    signal:AbortSignal,required:boolean,gate=false) {
  if(!notify||!required||signal.aborted)return;
  const invalid=gate && error instanceof BridgeError &&
    ['INVALID_MODEL_OUTPUT','INCOMPLETE','EMPTY_RESPONSE'].includes(error.code);
  if(!invalid && !isModelUnavailable(error))return;
  try{await notify(message,signal,invalid?'gate-output':undefined);}catch{/* Preserve the inference failure. */}
}
