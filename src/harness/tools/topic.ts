import { z } from 'zod';
import { containsCredentials, maskMentions } from '../../shared/sensitive-text.js';
import { fuzzyArgs, type HistoryHit } from '../history-search.js';
import { lookup, type MainToolRegistry } from './host.js';
import { boundedText } from '../gate-summary.js';
import { BridgeError } from '../../shared/errors.js';

const name='topic_summary';
const args=z.strictObject({
  query:fuzzyArgs.shape.query.optional(),terms:fuzzyArgs.shape.terms,
  source:z.string().regex(/^T[a-f0-9]{8}-[1-8]$/).optional(),
}).refine(a=>a.source ? !a.query && !a.terms : !!a.query);
const text=(text:string)=>[{type:'text' as const,text}];
const missing='没有找到足够的群内讨论依据，暂时不能下结论。';
const privateInfo=/(?:身份证|真名|手机号|家庭住址|工资|收入|病历|验证码|密码|个人画像|〔凭据已移除〕|https?:\/\/|\d{7,}|[\w.-]+@[\w.-]+)/iu;
export const safe=(value:string)=>!!value.trim() && !containsCredentials(value) && !privateInfo.test(value);

// Require an in-range source for every claim. Only the host mints public
// references, and an unsupported line never becomes a verified conclusion.
function claims(answer:string,count:number) {
  const lines=[];
  for (const raw of answer.split('\n').slice(0,8)) {
    const match=/^(已决定|仍有分歧|待确认)[｜|：:]\s*([^［\[\]］]{1,180}?)\s*((?:\[[1-8]\]\s*)+)$/.exec(raw.trim());
    if (!match || !safe(match[2]!) || /@|#[\w-]{12}|T[a-f0-9]{8}-/i.test(match[2]!)) continue;
    const refs=[...new Set(Array.from(match[3]!.matchAll(/\[(\d)\]/g),m=>Number(m[1])))];
    if (refs.some(i=>i>count)) continue;
    lines.push({section:match[1]!,body:match[2]!.trim(),refs});
  }
  return lines;
}

export function registerTopic(tools:MainToolRegistry) {
  tools.register({
    name,title:'群议题小结与来源核对',agent:{reuse:false},
    description:'总结本群共同议题的最新决定、分歧和待确认项并附来源。query 写议题，terms 可填关键词。核对上次依据时只传 source（如 T1234abcd-1）。不汇总个人资料。',
    schema:args,phases:['initial','followUp'],isAvailable:turn=>!!turn.topicEnabled,
    execute:(args,ctx)=>{
      const host=lookup(ctx.host);
      const {archive,rankHistory}=host.ports;
      const sources=archive?.topicSources;
      const {last,context}=host.turn;
      if (!archive || !sources) throw new BridgeError('HISTORY_UNAVAILABLE','No topic sources.');
      if (args.source) {
        const source=args.source;
        const excerpt=sources.lookup(last,source);
        if (!excerpt || !safe(excerpt)) return {kind:'deliver',segments:text('这条依据已失效或不在你当前会话的可查范围内。')};
        return {kind:'deliver',segments:text(args.source+' · 原话摘录\n'+maskMentions(excerpt)),
          beforeDelivery:()=>{
            if (sources.lookup(last,source)!==excerpt) throw new BridgeError('QQ_DENIED','Source revoked.');
          }};
      }
      const query=args.query!;
      if (!safe(query) || args.terms?.some(term=>!safe(term)))
        return {kind:'deliver',segments:text('我只能总结本群共同讨论的议题。')};
      const view=host.view();
      let valid=()=>true;
      return {kind:'defer',name:'群议题小结',acknowledgement:'我翻一下群里的讨论，把定下来的事和分歧分开列。',valid:()=>valid(),
        run:async (abort,progress)=>{
          host.check(name,abort);
          progress('memory');
          return archive.withHistory(last,context.triggers[0]!.id,{name:'history_fuzzy',args:{query,terms:args.terms}},abort,async (result,current)=>{
            host.check(name,current);
            const candidates=result.items.filter(hit=>hit.sender!=='bot' && safe(hit.text));
            if (!candidates.length) return text(missing);
            const hits=(await rankHistory(query,candidates,8,current))
              .filter(hit=>candidates.includes(hit)).sort((a,b)=>a.time.localeCompare(b.time));
            host.check(name,current);
            if (!hits.length) return text(missing);
            progress('writing');
            const items=hits.map((hit:HistoryHit,i)=>({index:i+1,time:hit.time,text:maskMentions(hit.text),clipped:hit.clipped}));
            const parts=await host.answer(view,name,{query,items,status:result.status},current);
            host.check(name,current);
            const lines=claims(parts.map(p=>p.type==='text'?p.text:'').join('\n'),items.length);
            if (!lines.length) return text(missing);
            // A valid source number proves provenance only. Require a
            // supporting passage for a positive decision and show it.
            for (const line of lines) {
              if (line.section!=='已决定') continue;
              const evidence=line.refs.map(i=>items[i-1]!);
              const confirmed=evidence.filter(row=>!row.clipped).flatMap(row=>row.text.split(/[，,。；;！!\n]/u))
                .find(clause=>clause.includes(line.body) &&
                  /已决定|确定|定在|敲定|确认|改到|改为|就按|决定|最终/.test(clause) &&
                  !/待讨论|待确认|未定|尚未|还没|暂定|未确定|不确定|待定|可能|取消|不再|[?？]/.test(clause));
              if (confirmed) {
                line.body+='（原话「'+boundedText(confirmed,120)+'」）';
              } else {
                line.section='待确认';
                line.body='现有记录不足以确认，原话「'+boundedText(evidence[0]!.text,120)+'」';
              }
            }
            const refs=new Set(lines.flatMap(line=>line.refs));
            const code=sources.issue(last,hits,refs);
            if (!code) return text(missing);
            valid=()=>[...refs].every(i=>!!sources.lookup(last,code+'-'+i));
            const sections=['已决定','仍有分歧','待确认'].flatMap(section=>lines.filter(l=>l.section===section)
              .map(l=>section+'｜'+l.body+' '+l.refs.map(i=>'['+code+'-'+i+']').join('')));
            const scope=result.status==='partial' ? '本次只检索了部分记录。' : '仅依据检索到的发言。';
            return text([...sections,scope+'发起人可在本群 30 分钟内用编号核对原话。'].join('\n'));
          });
        }};
    },
  });
}
