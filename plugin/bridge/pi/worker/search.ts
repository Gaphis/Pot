import type { Model } from '@earendil-works/pi-ai';
import { searchAdapters } from '../../../providers/search-catalog.js';
import { BridgeError, piTargetFor } from '../../../../bridge/protocol.js';
import type { Runtime } from './provider-plugin.js';

const adapters=new Map(searchAdapters.map(adapter=>[adapter.profile.provider,adapter]));
if (adapters.size!==searchAdapters.length || searchAdapters.some(a=>a.mode!==a.profile.mode))
  throw Error('Conflicting Pi search adapters.');

export function searchAdapter(model:Model<string>) {
  const adapter=adapters.get(model.provider);
  return adapter?.supports(model) ? adapter : undefined;
}

export async function searchWeb(query:string,signal:AbortSignal,pi?:Runtime,legacyProvider?:string) {
  const target=pi && piTargetFor(pi.selection,'web');
  const model=target?.ready && target.search && pi?.runtime.getModel(target.provider,target.model);
  const adapter=model ? searchAdapter(model) : !pi && legacyProvider ? adapters.get(legacyProvider) : undefined;
  if (adapter?.mode!=='direct' || (!pi && !(adapter.profile.mode==='direct' && adapter.profile.legacy)))
    throw new BridgeError('DISABLED','Direct search unavailable.');
  const key=pi ? (await pi.runtime.getAuth(adapter.profile.provider,{signal}))?.auth.apiKey??'' : undefined;
  return adapter.run(query,signal,key);
}
