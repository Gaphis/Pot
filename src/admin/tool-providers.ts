import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { BridgeError } from '../shared/errors.js';
import { webLinks, webQuery } from '../shared/web-contract.js';
import { Providers } from '../harness/providers.js';
import type { Config } from '../harness/contracts.js';
import type { DrawingProvider, DrawingProviders } from '../harness/drawings.js';
import type { ModelRouter } from '../harness/models.js';
import { WebAgent, type ResearchTools } from '../harness/web.js';
import { comfyProviders } from '../plugin/comfyui/index.js';
import { local } from './loopback.js';
import { localVoice } from './local-voice.js';

type Search = NonNullable<ResearchTools['search']>;
const response = z.object({results:z.array(z.unknown())});
const searchHit = z.object({title:z.string().trim().min(1),url:z.string()});

export function searxng(file:string):Search | undefined {
  let port:number;
  try {
    const config=JSON.parse(readFileSync(file,'utf8'));
    port=z.int().min(1).max(65535).parse(config.searxng.port);
  } catch { return; }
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

// Provider IDs live only in operator configuration. Neither prompts nor
// model arguments can name an endpoint, change its port or select credentials.
export function toolProviders(root:string, config:Config, router:ModelRouter, enableSearch:boolean) {
  const voice=localVoice(join(root,'voice.local.json'),()=>config.tools.providers.reply_voice);
  const localSearch=searxng(join(root,'search.local.json'));
  const selectedSearch=()=>config.tools.providers.web_research ?? 'pi';
  const searchIds=()=>{
    const tools=router.researchTools('availability');
    if (!tools) return [];
    return [...(tools.search ? ['pi'] : []),...(localSearch ? ['searxng'] : [])];
  };
  const webAgent=enableSearch ? new WebAgent(scope=>{
    const tools=router.researchTools(scope);
    if (!tools) return;
    const search=new Providers<Search>()
      .register('pi',()=>tools.search)
      .register('searxng',()=>localSearch);
    return {...tools,search:search.resolve(selectedSearch())};
  },searchIds,direct=>direct ? !!router.researchTools('availability')?.fetch
    : searchIds().includes(selectedSearch())) : undefined;

  const comfy=comfyProviders(join(root,'comfyui.json'));
  const providers=new Providers<DrawingProvider>().register('pi',()=>router.drawingProvider());
  for (const [model,provider] of comfy.endpoints) providers.register('comfyui.'+model,()=>provider);
  const drawings:DrawingProviders={
    providers,get defaultId(){return config.tools.providers.draw ?? 'pi';},
    named:new Map([...comfy.endpoints.keys()].map(name=>[name,'comfyui.'+name])),
    memory:comfy.memory,
  };
  return {voice,webAgent,drawings};
}
