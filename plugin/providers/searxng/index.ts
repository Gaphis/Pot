import { existsSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { BridgeError } from '../../../shared/errors.js';
import { webLinks, webQuery } from '../../../shared/web-contract.js';
import type { LocalRequest,Search,ServicePlugin } from '../../../harness/service-plugin.js';

const response = z.object({results:z.array(z.unknown())});
const searchHit = z.object({title:z.string().trim().min(1),url:z.string()});

function searxng(file:string,local:LocalRequest):Search | undefined {
  if (!existsSync(file)) return;
  const config=JSON.parse(readFileSync(file,'utf8'));
  if (config.searxng===null || config.searxng===undefined) return;
  const port=z.int().min(1).max(65535).parse(config.searxng.port);
  return async (query,signal)=>{
    const prompt=webQuery.safeParse(query);
    if (!prompt.success) throw new BridgeError('WEBFETCH_BLOCKED','Rejected search query.');
    const path='/search?'+new URLSearchParams({format:'json',q:prompt.data});
    const bytes=await local(port,path,AbortSignal.any([signal,AbortSignal.timeout(10000)]),undefined,2*1024*1024);
    const {results}=response.parse(JSON.parse(bytes.toString()));
    const links=[];
    for (const item of results) {
      const hit=searchHit.safeParse(item).data;
      if (!hit) continue;
      const link=webLinks.element.safeParse({title:hit.title.slice(0,180),url:hit.url});
      if (link.success) links.push(link.data);
      if (links.length===6) break;
    }
    return links;
  };
}

export default {
  id:'searxng',localSearch:{defaultPort:8080},
  search(root,local) {
    const search=searxng(join(root,'search.local.json'),local);
    return ()=>search;
  },
} satisfies ServicePlugin;
