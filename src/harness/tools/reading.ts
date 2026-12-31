import { z } from 'zod';
import { actionSource } from '../../shared/content.js';
import { maskMentions } from '../../shared/sensitive-text.js';
import { BridgeError } from '../../shared/errors.js';
import { bounds,exactArgs } from '../history-search.js';
import { chat,lookup,type MainToolRegistry } from './host.js';
import { serviceTool } from './services.js';
import { safe } from './topic.js';

const text=(text:string)=>[{type:'text' as const,text}];

export function registerForward(tools:MainToolRegistry) {
  const schema=z.strictObject({});
  tools.register({
    ...serviceTool<z.infer<typeof schema>,'forward_read'>('forward_read',read=>(_,ctx)=>{
      const host=chat(ctx.host);
      const {last,context}=host.turn;
      const origin=context.triggers.find(m=>m.attachments.some(a=>a.kind==='forward' && !a.quoted && !a.path));
      const view=host.view();
      const source=host.forward;
      if (!source || !origin) throw new BridgeError('QQ_DENIED','No current forward.');
      return {kind:'defer',name:'读取合并转发',acknowledgement:'我看看这段聊天记录。',run:async(signal,progress)=>{
        host.check('forward_read',signal);
        progress('asset');
        const content=await read(abort=>{
          host.check('forward_read',abort);
          return source.read(last.groupId,last.userId,origin.id,abort);
        },signal).catch(error=>{
          host.check('forward_read',signal);
          if (error instanceof BridgeError && error.code==='QQ_DENIED') throw error;
          return undefined;
        });
        host.check('forward_read',signal);
        if (!content?.lines.length) return text('这条转发暂时读不到可用的文字。');
        progress('writing');
        return host.answer(view,'forward_read',content,signal);
      }};
    }),
    title:'合并转发读取',schema,agent:{reuse:false},
    description:'仅当用户要求阅读本轮 OneBot 合并转发时，调用 forward_read 读取文字。无需参数。',
    isAvailable:turn=>!!turn.forwardEnabled && turn.triggers.some(actionSource),
  });
}

export function registerRecap(tools:MainToolRegistry) {
  const schema=z.strictObject({from:exactArgs.shape.from,to:exactArgs.shape.to}).refine(({from,to})=>{
    try {
      const [start,end]=bounds(from,to,0);
      return end>start && end-start<=7*86400000;
    } catch {return false;}
  });
  tools.register({
    ...serviceTool<z.infer<typeof schema>,'group_recap'>('group_recap',sample=>(args,ctx)=>{
      const host=lookup(ctx.host);
      const {last,context}=host.turn;
      const view=host.view();
      const name='group_recap';
      const archive=host.ports.archive!;
      const unavailable=text('这段时间没有足够的可用群聊记录。');
      const valid=archive.historyGuard?.(last.groupId)??(()=>true);
      return {kind:'defer',name:'群聊回顾',acknowledgement:'我按时间整理一下这段群聊。',valid:()=>valid(),
        run:async(signal,progress)=>{
          host.check(name,signal);
          progress('memory');
          return archive.withHistory(last,context.triggers[0]!.id,{name,args},signal,async(result,current)=>{
            host.check(name,current);
            const rows=result.items.filter(row=>safe(row.text));
            const indexes=[...new Set(sample(rows,16))].filter(i=>Number.isInteger(i) && !!rows[i]).slice(0,16);
            const items=indexes.sort((a,b)=>a-b).map((i,index)=>({
              index:index+1,time:rows[i]!.time,text:maskMentions(rows[i]!.text),
            }));
            if (!items.length) return unavailable;
            while (Buffer.byteLength(JSON.stringify(items))>7300) items.pop();
            const partial=result.status==='partial' || items.length<result.items.length;
            progress('writing');
            const parts=await host.answer(view,name,{...args,items,partial},current);
            host.check(name,current);
            const lines=parts.flatMap(part=>part.type==='text'?part.text.split('\n'):[]).slice(0,8);
            const statements=lines.flatMap(line=>{
              const match=/^话题[｜|]\s*([^\[\]]{1,160}?)\s*((?:\[\d{1,2}\]\s*)+)$/.exec(line.trim());
              if (!match || !safe(match[1]!)) return [];
              const refs=Array.from(match[2]!.matchAll(/\[(\d+)\]/g),m=>Number(m[1]));
              if (refs.some(index=>!items[index-1])) return [];
              const first=Math.min(...refs);
              return [{first,text:items[first-1]!.time.slice(5,16)+' · '+match[1]}];
            });
            if (!statements.length) return unavailable;
            if (!valid()) throw new BridgeError('QQ_DENIED','History changed.');
            const ordered=statements.sort((a,b)=>a.first-b.first).map(item=>item.text);
            return text([...ordered,partial?'仅回顾部分可用记录。':'根据本群可见文字记录整理。'].join('\n'));
          });
        }};
    }),
    title:'群聊时间段回顾',schema,agent:{reuse:false},
    description:'用户想知道某段时间群里发生了什么时调用。from 和 to 填北京时间 YYYY-MM-DD HH:mm，今天可只填 HH:mm。跨日写全日期，最多七天。',
    isAvailable:t=>!!t.historyEnabled && t.triggers.every(m=>m.userId===t.triggers[0]?.userId),
  });
}
