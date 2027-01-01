import { isGroup } from '../../shared/channel.js';
import type { HarnessPorts } from '../ports.js';
import type { UsageTotals } from '../usage-report.js';
import { cardSegment } from './card-delivery.js';

type Stats=NonNullable<Awaited<ReturnType<NonNullable<HarnessPorts['groupUsage']>>>>;
const number=(value:number)=>value.toLocaleString('en-US');

// Render local counters only. The image uses Latin labels so it can be
// displayed on headless hosts without an installed CJK font.
async function renderImage({day,today,all}:Stats) {
  const {default:sharp}=await import('sharp');
  const metrics:[string,keyof UsageTotals][]=[
    ['Requests','calls'],['Input tokens','input'],['Cache read','cacheRead'],['Output tokens','output'],
    ['Failures','failed'],['Empty responses','empty'],['Retries','retries'],
  ];
  const lines=metrics.map(([name,key],i)=>{
    const y=215+i*43;
    return `<text x="36" y="${y}">${name}</text><text x="472" y="${y}" text-anchor="end">${number(today[key])}</text>
      <text x="730" y="${y}" text-anchor="end">${number(all[key])}</text>`;
  }).join('');
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="768" height="522">
    <rect width="768" height="522" fill="#f5f9f6"/>
    <rect width="768" height="147" fill="#154d3b"/>
    <g font-family="sans-serif" font-size="23" fill="#183c31">
      <text x="36" y="53" fill="#fff" font-size="30" font-weight="bold">Group token usage</text>
      <text x="36" y="104" fill="#cceadd">${day} · UTC+8</text>
      <g text-anchor="end" fill="#fff">
        <text x="472" y="53">Today</text><text x="730" y="53">All time</text>
        <text x="472" y="107" font-size="32">${number(today.totalTokens)}</text>
        <text x="730" y="107" font-size="32">${number(all.totalTokens)}</text>
      </g>${lines}
    </g>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

export async function usageSegments(groupId:string,ports:Pick<HarnessPorts,'output'|'groupUsage'>,signal:AbortSignal) {
  if (!isGroup(groupId)) return [{type:'text' as const,text:'请在群聊中使用 /usage。'}];
  let stats:Stats|undefined;
  try {stats=await ports.groupUsage?.(groupId);}
  catch {return [{type:'text' as const,text:'当前用量存储异常，请稍后再试。'}];}
  if (!stats) return [{type:'text' as const,text:'当前没有可查询的群用量记录。'}];
  const {day,today,all}=stats;
  const lines=(label:string,s:UsageTotals)=>[
    label+' · '+number(s.totalTokens)+' Token',
    '请求 '+s.calls+' 次 · 失败 '+s.failed+' · 空响应 '+s.empty+' · 重试 '+s.retries,
    '输入 '+number(s.input)+' · 输出 '+number(s.output)+' · 缓存读 '+number(s.cacheRead),
  ];
  const current=lines('今日 '+day,today),total=lines('累计',all);
  const note=stats.skipped?['已跳过 '+stats.skipped+' 条损坏记录']:[];
  const text=['本群用量统计',...current,...total,...note].join('\n');
  const markdown=['# 本群用量统计',...current,...total,...note].map((line,i)=>i===1||i===4?'**'+line+'**':line).join('\n\n');
  return [await cardSegment(ports.output,groupId,{markdown,text,image:()=>renderImage(stats)},signal)];
}
