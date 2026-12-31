import type { ToolServices } from '../../shared/tool-services.js';
import { services } from '../service-catalog.js';
import { Providers } from '../providers.js';
import type { ServicePlugin } from '../service-plugin.js';
import type { ToolHandler } from '../tools.js';
import type { ToolHost } from './host.js';

// Resolve only installed implementations. An unknown explicit selection
// must never fall through to a different supplier.
export function implementations<K extends keyof ToolServices>(name:K,plugins:readonly ServicePlugin[]=services) {
  const entries=new Providers<ToolServices[K]>();
  for (const plugin of plugins) {
    const binding=plugin.capabilities?.[name];
    if (!binding) continue;
    const create=()=>binding.run as ToolServices[K];
    entries.register(plugin.id,create);
    if (binding.default) entries.register('default',create);
  }
  return entries;
}

export function serviceTool<T,K extends keyof ToolServices>(name:K,
    handler:(run:ToolServices[K])=>ToolHandler<T,ToolHost>) {
  const installed=implementations(name);
  const execute=new Providers<ToolHandler<T,ToolHost>>();
  for (const id of installed.ids()) execute.register(id,()=>handler(installed.resolve(id)!));
  return {name,execute,providerIds:()=>installed.ids().filter(id=>id!=='default')};
}
