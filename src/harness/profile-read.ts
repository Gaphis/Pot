import { separateProfile, type Profile } from './profile.js';
import { replyGuidance } from './reply-preferences.js';

// Read requests must reach Main. Do not use these requests as profile evidence.
export function readsProfile(text:string) {
  return /(?:重新读|重读|读取|查阅|查询|查看|再读|读一下|查一下|看一下|看看|看下|查下).{0,110}(?:画像|个人档案)|(?:画像|个人档案).{0,12}(?:重新读|重读|读取|查阅|查看|再读|读一下|看一下)/su.test(text);
}

export type ProfileReference = {
  traits?:string[];
  explicit?:string[];
  inferred?:string[];
};

export type ProfileReadResult =
  | {status:'unknown'|'ambiguous'|'empty'|'limited'|'unavailable'}
  | ReadSnapshot;

type ReadSnapshot = {
  status:'updated'|'current';
  subject:'self'|'member';
  guidance:ProfileReference;
  isCurrent:()=>boolean;
};

export type ProfileReadPlan = (signal:AbortSignal,allowed:()=>boolean)=>Promise<ProfileReadResult>;

// The model receives a small communication guide, never the editor view,
// unverified drafts, event text, evidence, or identifiers from the database.
export function communicationGuide(profile:Profile):ProfileReference {
  const {stable,summary,preferences}=separateProfile(profile);
  const safe=(value:string)=>!/(?:真实姓名|真名|地址|电话|手机|身份证|工作单位|账号|病史|诊断|收入|密码|验证码|https?:|\d{7,}|[\w.-]+@[\w.-]+)/iu.test(value);
  const traits=stable.filter(f=>['interest','preference','communication'].includes(f.kind) &&
    safe(f.text) && !f.evidence.some(e=>e.source.startsWith('manual-')))
    .sort((a,b)=>Number(summary.includes(b.ref))-Number(summary.includes(a.ref)))
    .slice(0,3).map(f=>f.text);
  const hints=replyGuidance(preferences.filter(f=>f.kind!=='replyManual' && f.topic!=='称呼' && safe(f.text)));
  return {
    ...(traits.length && {traits}),
    ...(hints?.explicit.length && {explicit:hints.explicit.slice(0,3)}),
    ...(hints?.inferred.length && {inferred:hints.inferred.slice(0,2)}),
  };
}

export const readFailure = {
  ambiguous:'有好几个可能的人，单独 @ 一下你指的那位吧',
  unknown:'我没认出是哪位群友，单独 @ 一下对方吧',
  empty:'还没有足够的发言能整理出交流偏好',
  limited:'今天通过 @ 发起的画像更新次数已用完啦',
  unavailable:'这次没能确认最新的画像，稍后再试吧',
};

// Also catch a single short fact, including a preference without its label.
export function protectProfileReply(text:string,result:ReadSnapshot) {
  const normalize=(s:string)=>s.replace(/[\s\p{P}]/gu,'').toLowerCase();
  const output=normalize(text);
  const fields=Object.values(result.guidance).flat().map(value=>normalize(value.split(' · ').at(-1)!));
  if (/"(?:guidance|traits|explicit|inferred)"\s*:|\bprofile_read\b|#[\w-]{12}\b/iu.test(text) ||
      fields.some(value=>value && output.includes(value)))
    return result.status==='updated' ? '记好啦，之后聊天我会留意的' : '看过啦，之后聊天我会留意的';
  return text;
}
