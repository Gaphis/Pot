import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { BridgeError, webLinks, webQuery } from '../bridge/protocol.js';
import { Providers } from '../harness/providers.js';
import type { Config } from '../harness/contracts.js';
import type { DrawingProvider, DrawingProviders } from '../harness/drawings.js';
import type { ModelRouter } from '../harness/models.js';
import { WebAgent, type ResearchTools } from '../harness/web.js';
import { comfyProviders } from '../plugin/comfyui/index.js';
import { local } from './loopback.js';
import { localVoice } from './local-voice.js';

type Search = NonNullable<ResearchTools['search']>;
const response = z.object({results:z.array(z.object({title:z.string(),url:z.string()}))});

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
    const bytes=await local(port,path,AbortSignal.any([signal,AbortSignal.timeout(10000)]));
    const {results}=response.parse(JSON.parse(bytes.toString()));
    return results.flatMap(r=>{
      const link=webLinks.element.safeParse({title:r.title.slice(0,180),url:r.url});
      return link.success ? [link.data] : [];
    }).slice(0,6);
  };
}

// Provider IDs live only in operator configuration. Neither prompts nor
// model arguments can name an endpoint, change its port or select credentials.
export function toolProviders(root:string, config:Config, router:ModelRouter, enableSearch:boolean) {
  const voice=localVoice(join(root,'voice.local.json'),()=>config.tools.providers.reply_voice);
  const localSearch=searxng(join(root,'search.local.json'));
  const webAgent=enableSearch ? new WebAgent(scope=>{
    const tools=router.researchTools(scope);
    if (!tools) return;
    const search=new Providers<Search>()
      .register('pi',()=>tools.search)
      .register('searxng',()=>localSearch);
    return {...tools,search:search.resolve(config.tools.providers.web_research ?? 'pi')};
  }) : undefined;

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
