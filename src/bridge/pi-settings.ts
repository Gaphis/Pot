import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { agentRole,piSelection,type PiSelection } from './protocol.js';
import { codexImages,defaultModel,readAssignments,resolveAssignment,thinkingOptions } from './agent-models.js';
import { configurePiNetwork } from './pi-network.js';

// Run only inside Pi Bridge. Use the same profile, credential store, model
// catalog and OAuth refresh path as the pinned Pi terminal.
export async function loadPiSettings() {
  const settings=SettingsManager.create(process.cwd());
  configurePiNetwork(settings);
  const runtime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false});
  const defaults=defaultModel(settings);
  const overrides=readAssignments();
  const resolved=agentRole.options.filter(role=>overrides[role]).map(role=>
    [role,resolveAssignment(overrides,role,defaults)] as const);
  const ids=new Set([defaults.provider,...resolved.map(([,v])=>v.provider)]);
  const providers=[...ids].filter(id=>runtime.getProvider(id));
  if(providers.length)await runtime.refresh({providers,allowNetwork:false});
  const codexOAuth=providers.includes('openai-codex') &&
    (await runtime.checkAuth('openai-codex').catch(()=>undefined))?.type==='oauth';
  function target({provider,model,thinkingLevel}:ReturnType<typeof defaultModel>):PiSelection {
    const selected=runtime.getModel(provider,model);
    const options=selected&&thinkingOptions(settings,selected);
    const level=options?.levels.find(v=>v===thinkingLevel)??options?.savedLevel??options?.defaultLevel??'off';
    const ready=!!selected && runtime.hasConfiguredAuth(provider);
    return {provider,model:model||'unconfigured',ready,reasoning:level==='off'?'none':level,
      ...(ready && codexOAuth && selected && codexImages(selected) && {imageGeneration:true as const}),
      images:ready && !!selected?.input.includes('image'),
      search:ready && provider==='deepseek' && /^https:\/\/api\.deepseek\.com(?:\/|$)/.test(selected!.baseUrl)};
  }
  const agents=Object.fromEntries(resolved.map(([role,m])=>[role,target(m)]));
  const selection=piSelection.parse({...target(defaults),...(resolved.length&&{agents})});
  return {runtime,selection};
}
