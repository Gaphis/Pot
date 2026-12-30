import type { Model } from '@earendil-works/pi-ai';
import { BridgeError,type Completion } from '../../../../bridge/protocol.js';
import { speechAdapters } from '../../../content/speech-catalog.js';

// Only compiled adapters are callable. The role selects a model, never a
// conversion method. Missing or incompatible plugins fail closed.
const adapters=new Map(speechAdapters.map(item=>[item.id,item]));
if (adapters.size!==speechAdapters.length) throw Error('Duplicate speech plugin.');
const defaults=speechAdapters.filter(adapter=>adapter.default);
if (defaults.length>1) throw Error('Duplicate default speech plugin.');
const fallback=defaults[0]?.defaultTarget;
export const sttDefault={
  provider:fallback?.provider??'unconfigured',model:fallback?.model??'unconfigured',
  thinkingLevel:fallback && fallback.reasoning!=='none' ? fallback.reasoning : 'off' as const,
};
export function speechAdapter(model:Model<string>) {
  const matching=speechAdapters.filter(adapter=>adapter.supports(model));
  return matching.length===1 ? matching[0] : undefined;
}

export function withSpeech(request:Completion,model:Model<string>,native:boolean) {
  if (request.role!=='stt' && request.audioPcm===undefined && !request.audioPlugin) return;
  const adapter=request.audioPlugin && adapters.get(request.audioPlugin);
  if (!native || !adapter || !adapter.supports(model) || request.role!=='stt' || !request.audioPcm ||
      request.tools || request.captionId || request.imagePlugin || request.sessionId || request.webSearch || request.imageSha256 || request.jsonObject ||
      request.messages.length!==1 || request.messages[0]?.role!=='user')
    throw new BridgeError('DISABLED','Speech requires an isolated request and a matching plugin.');
  const pcm=Buffer.from(request.audioPcm,'base64');
  if (!pcm.length || pcm.length>16000*2*60 || pcm.length%2)
    throw new BridgeError('INVALID_REQUEST','Invalid speech samples.');
  return adapter.encode(pcm);
}
