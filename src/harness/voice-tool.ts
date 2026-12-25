import { channelFor } from '../shared/channel.js';
import { z } from 'zod';
import type { TurnData } from './turn-data.js';

export const voiceArgs = z.strictObject({
  text: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/),
});

export function voiceTurn(input: TurnData) {
  return !!input.voiceEnabled && channelFor(input.triggers[0]?.groupId ?? '').voice && !input.followUp && !input.web && !input.scheduled && !input.scheduleFeedback;
}

// Validate only the model's own capability claim. Never use the user's
// words or this check to force a voice delivery, and allow ordinary refusals.
export function falseVoiceDependency(text: string) {
  const claim = text.replace(/\s+/g,'');
  if (!/语音|出声|开口|发声|音频|说话/u.test(claim)) return false;
  if (/不(?:用|需要|必)|无需|无须|不依赖|你的|你那边|你那儿/u.test(claim)) return false;
  return /(?:没(?:有)?|未|缺(?:少)?|需要|得先|还得|要先)(?:安装|装上?|接上?|接入|添加|启用|连接|开通|加载)?(?:Sound(?:插件)?|语音插件)/iu.test(claim) ||
    /(?:Sound(?:插件)?|语音插件)(?:还|暂时)?(?:没|未)(?:有)?(?:装|接|启用|连|开通|加载)/iu.test(claim);
}

export const voiceHint = '当前 QQ 群聊和私聊均已接入本机语音合成，reply_voice 是可直接使用的语音回复工具。你只提供台词，QQ 宿主在本机合成并发送，不需要额外插件。以本轮可用工具为准，旧回复和关联摘要都不能说明当前工具是否可用。' +
        '对方要求语音、试音，或指出上次回复发成了文字时，若接受请求，直接调用 reply_voice，text 填要说的话。不要只把台词打出来。只问能力时按实际情况回答。' +
        '结合人设和语境自行决定是否开口，也可婉拒。语音用自然中文口语，最多120字，避免舞台说明、表情和格式。对方要求文字时，以及链接、代码、长篇说明和工具回执，均用文字。' +
        '只回复当前会话，不转发给别人，不与其他工具混用。isSelf 消息含 audio/silk 时，text 是已发送语音的转写。';
