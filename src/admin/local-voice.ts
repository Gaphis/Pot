import { readFileSync } from 'node:fs';
import { Providers } from '../harness/providers.js';
import { local } from './loopback.js';
import { z } from 'zod';
import { BridgeError } from '../shared/errors.js';
import { maxVoiceBytes } from '../shared/media.js';
import type { VoiceProvider } from '../harness/contracts.js';

const endpoint = z.strictObject({
  port:z.int().min(1).max(65535),
  voice:z.string().regex(/^[a-zA-Z0-9_-]{0,64}$/),
  model:z.string().trim().min(1).max(128).optional(),
});
const settings = endpoint.partial({port:true,voice:true}).extend({
  enabled: z.boolean(),
  provider: z.string().min(1).default('qwen3-tts'),
  profiles:z.record(z.string(),endpoint).default({}),
  timeoutSeconds: z.int().min(1).max(180).default(60),
});
const unavailable = () => new BridgeError('VOICE_SERVICE', 'Local speech service unavailable.');

type Settings = z.infer<typeof endpoint>;
type Adapter = (config:Settings, text:string, signal:AbortSignal)=>Promise<Buffer>;
const adapters = new Providers<Adapter>();
adapters.register('qwen3-tts',()=>async ({port,voice},input,abort)=>{
  const probe=AbortSignal.any([abort,AbortSignal.timeout(3000)]);
  const models=JSON.parse((await local(port,'/v1/models',probe)).toString());
  if (!Array.isArray(models.data) || !models.data.some((model:{id?:unknown;root?:unknown})=>
    model?.id==='qwen3-tts' && typeof model.root==='string' && model.root.endsWith('-Base'))) throw unavailable();
  const names=JSON.parse((await local(port,'/v1/audio/voices',probe)).toString()).voices;
  if (!Array.isArray(names) || !names.includes(voice)) throw unavailable();
  return local(port,'/v1/audio/speech',abort,{
    model:'qwen3-tts',task_type:'Base',language:'Chinese',voice,input,response_format:'wav',
  },maxVoiceBytes);
});
adapters.register('openai-compatible',()=>({port,voice,model},input,signal)=>
  local(port,'/v1/audio/speech',signal,{model:model ?? 'tts-1',voice,input,response_format:'wav'},maxVoiceBytes));


export function localVoice(file: string, selected?: () => string | undefined): VoiceProvider | undefined {
  let config: z.infer<typeof settings>;
  try {
    config = settings.parse(JSON.parse(readFileSync(file,'utf8')));
    if (!config.enabled) return;
    if (!config.voice && !Object.keys(config.profiles).length) throw unavailable();
  } catch {
    console.warn('本机语音配置不可用，继续使用文字回复。');
    return;
  }
  const {timeoutSeconds} = config;
  const choice=()=>selected?.() ?? config.provider;
  // The top-level port belongs to exactly one protocol. Other adapters
  // must opt in with their own endpoint, even if they share a listener.
  const endpointFor=(id:string)=>config.profiles[id] ??
    (id===config.provider && config.port && config.voice
      ? {port:config.port,voice:config.voice,model:config.model} : undefined);
  const providerIds=adapters.ids().filter(id=>!!endpointFor(id)?.voice);
  let busy = false;
  return {
    providerIds,
    available:()=>providerIds.includes(choice()),
    async synthesize(text,signal) {
      signal.throwIfAborted();
      if (busy) throw new BridgeError('VOICE_BUSY','Voice worker is busy.');
      busy = true;
      try {
        const abort = AbortSignal.any([signal,AbortSignal.timeout(timeoutSeconds*1000)]);
        const id=choice();
        const adapter=adapters.resolve(id);
        const profile=endpointFor(id);
        if (!adapter || !profile?.voice) throw unavailable();
        const data = await adapter(profile,text,abort);
        abort.throwIfAborted();
        if (data.length < 44 || data.toString('latin1',0,4)!=='RIFF' || data.toString('latin1',8,12)!=='WAVE')
          throw unavailable();
        return data;
      } catch {
        signal.throwIfAborted();
        throw unavailable();
      } finally { busy = false; }
    },
  };
}
