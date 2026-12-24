import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { z } from 'zod';
import { BridgeError } from '../bridge/protocol.js';
import type { VoiceProvider } from '../harness/contracts.js';

const settings = z.strictObject({
  enabled: z.boolean(),
  port: z.int().min(1).max(65535),
  voice: z.string().regex(/^[a-zA-Z0-9_-]{0,64}$/),
  timeoutSeconds: z.int().min(1).max(180).default(60),
});
const unavailable = () => new BridgeError('VOICE_SERVICE', 'Local speech service unavailable.');

// No redirects, external origins, inherited proxies, file names, or user-provided voice IDs.
function local(port: number, path: string, signal: AbortSignal, json?: object) {
  const payload = json && Buffer.from(JSON.stringify(json));
  const limit = payload ? 4 * 1024 * 1024 : 256 * 1024;
  return new Promise<Buffer>((resolve,reject) => {
    const req = request({ hostname:'127.0.0.1', port, path, signal, agent:false,
      method:payload ? 'POST' : 'GET', maxHeaderSize:16384,
      headers:payload ? {'Content-Type':'application/json','Content-Length':payload.length} : {},
    },res => {
      const chunks:Buffer[] = [];
      let bytes = 0;
      res.on('error',reject);
      if (res.statusCode!==200 || Number(res.headers['content-length'])>limit) {
        res.destroy(unavailable());
        return;
      }
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > limit) res.destroy(unavailable());
        else chunks.push(chunk);
      });
      res.on('end',()=>resolve(Buffer.concat(chunks,bytes)));
    });
    req.on('error',reject);
    req.end(payload);
  });
}

export function localVoice(file: string): VoiceProvider | undefined {
  let config: z.infer<typeof settings>;
  try {
    config = settings.parse(JSON.parse(readFileSync(file,'utf8')));
    if (!config.enabled) return;
    if (!config.voice) throw unavailable();
  } catch {
    console.warn('本机语音配置不可用，继续使用文字回复。');
    return;
  }
  const {port,voice,timeoutSeconds} = config;
  let busy = false;
  return {
    async synthesize(text,signal) {
      signal.throwIfAborted();
      if (busy) throw new BridgeError('VOICE_BUSY','Voice worker is busy.');
      busy = true;
      try {
        const abort = AbortSignal.any([signal,AbortSignal.timeout(timeoutSeconds*1000)]);
        const probe = AbortSignal.any([abort,AbortSignal.timeout(3000)]);
        const models = JSON.parse((await local(port,'/v1/models',probe)).toString());
        const model = models.data?.[0];
        if (model?.id!=='qwen3-tts' || !model.root?.endsWith('-Base')) throw unavailable();
        const names = JSON.parse((await local(port,'/v1/audio/voices',probe)).toString()).voices;
        if (!Array.isArray(names) || !names.includes(voice)) throw unavailable();
        const data = await local(port,'/v1/audio/speech',abort,{
          model:'qwen3-tts', task_type:'Base', language:'Chinese', voice, input:text, response_format:'wav',
        });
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
