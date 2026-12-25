import { voiceArgs, voiceHint, voiceTurn } from '../voice-tool.js';
import { chat, handled, type MainToolRegistry } from './host.js';

export function registerVoice(tools:MainToolRegistry) {
  tools.register({
    title:'语音回复',
    name:'reply_voice',description:'用本机音色回复当前 QQ 会话。text 只填要朗读的自然口语。',
    schema:voiceArgs,promptHint:voiceHint,isAvailable:voiceTurn,
    providerIds:({voice})=>voice?.providerIds ?? [],
    execute:({text},ctx)=>{
      const host=chat(ctx.host);
      return handled(host.speak({
        message:host.turn.last,sourceIds:host.sourceIds,send:host.send,allowed:host.active,
      },host.voice!,text,ctx.signal,host.onVoiceFallback));
    },
  });
}
