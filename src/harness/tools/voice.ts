import { voiceArgs, voiceHint, voiceTurn } from '../voice-tool.js';
import { chat, handled, type MainToolRegistry } from './host.js';

export function registerVoice(tools:MainToolRegistry) {
  tools.register({
    title:'语音回复',
    name:'reply_voice',description:voiceHint,
    schema:voiceArgs,isAvailable:voiceTurn,
    providerIds:({voice})=>voice?.providerIds ?? [],
    execute:({text},ctx)=>{
      const host=chat(ctx.host);
      return handled(host.speak({
        message:host.turn.last,sourceIds:host.sourceIds,send:host.send,allowed:host.active,
      },host.voice!,text,ctx.signal,host.onVoiceFallback));
    },
  });
}
