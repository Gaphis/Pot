import { z } from 'zod';
import { publicPage,webFetchResult } from '../../shared/web-contract.js';
import { BridgeError } from '../../shared/errors.js';
import { untilAborted } from '../../shared/abort.js';
import { invalidTool } from '../tools.js';
import { serviceTool } from './services.js';
import type { MainToolRegistry } from './host.js';

export const watchConfig=z.strictObject({
  url:publicPage,
  minutes:z.int().min(15).max(10080),
  title:z.string().trim().min(1).max(60).regex(/^[^\p{Cc}\p{Cf}]+$/u),
});

export function registerWatch(tools:MainToolRegistry) {
  const schema=z.strictObject({url:publicPage});
  tools.register({
    ...serviceTool<z.infer<typeof schema>,'page_watch'>('page_watch',fingerprint=>async({url},ctx)=>{
      const host=ctx.host;
      if (host?.phase!=='watch') invalidTool();
      const page=webFetchResult.parse(await untilAborted(ctx.signal,()=>host.fetch(url,ctx.signal)));
      if (page.truncated || page.resolvedOnly) throw new BridgeError('WATCH_INCOMPLETE','Page incomplete.');
      const digest=fingerprint({title:page.title,content:page.content});
      return {kind:'feedback',data:z.string().regex(/^[a-f0-9]{64}$/).parse(digest)};
    }),
    title:'网页变化提醒',description:'按管理台保存的订阅检查公开网页。',schema,
    internal:true,timeoutMs:60000,isAvailable:turn=>!!turn.scheduled,
  });
}
