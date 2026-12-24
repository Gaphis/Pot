import { z } from 'zod';
import type { ContextInput } from './agents.js';

export const voiceArgs = z.strictObject({
  text: z.string().trim().min(1).max(120).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/),
});

const { $schema: _, ...parameters } = z.toJSONSchema(voiceArgs, {io:'input', target:'draft-7'});
export const voiceDefinition = {
  name: 'reply_voice',
  description: '使用本机已配置的合成音色给当前 QQ 会话回复一条语音。text 只填要朗读的自然口语。对方明确要听语音、试音或纠正上一条发成文字时，如愿意回应，优先调用此工具。无需另发文字。',
  parameters,
  constrainedSampling: false as const,
};

export function voiceTurn(input: ContextInput) {
  return !!input.voiceEnabled && !input.followUp && !input.web && !input.scheduled && !input.scheduleFeedback;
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
