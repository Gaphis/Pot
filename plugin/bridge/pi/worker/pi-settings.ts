import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { agentRole,piSelection,type PiSelection } from '../../../../bridge/protocol.js';
import { speechAdapter } from './pi-speech.js';
import { drawingAdapter } from './pi-drawing.js';
import { searchAdapter } from './search.js';
import { defaultModel,readAssignments,resolveAssignment,thinkingOptions } from './agent-models.js';
import { configurePiNetwork } from './pi-network.js';

// Run only inside Pi Bridge. Use the same profile, credential store, model
// catalog and OAuth refresh path as the pinned Pi terminal.
export async function loadPiSettings() {
  const settings=SettingsManager.create(process.cwd());
  configurePiNetwork(settings);
  const runtime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false});
  const defaults=defaultModel(settings);
  const overrides=readAssignments();
  const resolved=agentRole.options.filter(role=>role==='stt'||overrides[role]).map(role=>
    [role,resolveAssignment(overrides,role,defaults)] as const);
  const ids=new Set([defaults.provider,...resolved.map(([,v])=>v.provider)]);
  const providers=[...ids].filter(id=>runtime.getProvider(id));
  if(providers.length)await runtime.refresh({providers,allowNetwork:false});
  const oauth=new Set<string>();
  for (const provider of providers) {
    if ((await runtime.checkAuth(provider).catch(()=>undefined))?.type==='oauth') oauth.add(provider);
  }
  function target({provider,model,thinkingLevel}:ReturnType<typeof defaultModel>,speech=false):PiSelection {
    const selected=runtime.getModel(provider,model);
    const options=selected&&thinkingOptions(settings,selected);
    const level=options?.levels.find(v=>v===thinkingLevel)??options?.savedLevel??options?.defaultLevel??'off';
    const adapter=speech && selected ? speechAdapter(selected) : undefined;
    const authorized=(plugin?:{requiresOAuth?:boolean})=>!!plugin && (!plugin.requiresOAuth || oauth.has(provider));
    const ready=!!selected && runtime.hasConfiguredAuth(provider) &&
      (!speech || authorized(adapter));
    const drawing=selected && drawingAdapter(selected);
    const search=selected && searchAdapter(selected);
    return {provider,model:model||'unconfigured',ready,reasoning:level==='off'?'none':level,
      ...(ready && drawing && authorized(drawing) && {imageGeneration:true as const,drawingPlugin:drawing.id}),
      images:ready && !!selected?.input.includes('image'),
      search:ready && authorized(search),
      ...(ready && search && authorized(search) && {searchPlugin:search.profile.id})};
  }
  const agents=Object.fromEntries(resolved.filter(([role,m])=>role!=='stt'||overrides.stt||target(m,true).ready)
    .map(([role,m])=>[role,target(m,role==='stt')]));
  const selection=piSelection.parse({...target(defaults),...(Object.keys(agents).length&&{agents})});
  return {runtime,selection};
}
