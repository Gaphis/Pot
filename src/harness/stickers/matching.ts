import { stickerDecision, type Recognition } from '../recognition.js';

// These are local search synonyms, never triggers for sending a reply.
const moods = [
  ['开心','高兴','快乐','兴奋','雀跃','欢呼'],
  ['大笑','哈哈','笑死','爆笑','搞笑','憋笑'],
  ['无语','无奈','白眼','嫌弃','离谱','扶额'],
  ['委屈','哭','泪','难过','伤心','痛苦','悲伤'],
  ['生气','愤怒','气愤','怒','暴躁','气鼓鼓'],
  ['惊讶','震惊','吃惊','惊呆','目瞪口呆'],
  ['疑惑','问号','困惑','懵','不解','迷惑'],
  ['喜欢','爱心','抱抱','亲亲','比心','安慰'],
  ['害羞','脸红','腼腆','不好意思'],
  ['赞','支持','同意','鼓掌','佩服','厉害','点赞'],
  ['晚安','困','睡觉','疲惫','打哈欠'],
  ['打招呼','你好','挥手','招手','早安'],
  ['收到','好的','明白','ok','没问题'],
  ['尴尬','流汗','汗颜','窘迫'],
  ['调皮','坏笑','偷笑','得意','调侃'],
  ['吃瓜','围观','看戏','好奇'],
];

export function keywords(value:string) {
  const text=value.normalize('NFKC').toLowerCase().replace(/表情包|梗图|反应图|\bmeme\b/gu,' ');
  const words=new Set<string>();
  for (const group of moods) if (group.some(word=>word==='ok' ? /\bok\b/u.test(text) : text.includes(word))) words.add('@'+group[0]);
  for (const part of text.match(/[a-z0-9]+|\p{Script=Han}+|\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier}|\u200d\p{Extended_Pictographic})*|[\p{L}\p{N}]+/gu) ?? []) {
    if (part.length<=16) words.add(part);
    if (/\p{Script=Han}/u.test(part))
      for (let i=1;i<part.length;i++) words.add(part.slice(i-1,i+1));
  }
  return [...words].slice(0,128);
}

export function learnedTags(result:Recognition) {
  const approval=stickerDecision.safeParse(result?.sticker);
  if (!approval.success || !result.summary?.trim()) return;
  const {mood,scene}=approval.data;
  const full=[mood,scene,result.summary].join(' · ');
  if (/不是表情包|并非表情包|聊天记录|二维码|证件|验证码|联系方式|手机号|自拍|个人信息|账号|密码|口令|截图|https?:|\d{7,}/iu.test(full)) return;
  if (!keywords(mood).length || !keywords(scene).length) return;
  return full.replace(/[\p{Cc}\p{Cf}]/gu,c=>c==='\u200d'?c:' ')
    .slice(0,240).replace(/[\uD800-\uDBFF]$/,'').trim();
}
