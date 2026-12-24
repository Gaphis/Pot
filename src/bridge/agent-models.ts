import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, type ModelRuntime, type SettingsManager } from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import type { Model,ModelThinkingLevel } from '@earendil-works/pi-ai';
import { agentAssignments,agentRole,inheritFrom,type AgentRole,type AgentAssignments } from './protocol.js';

type Assignment={provider:string;model:string;thinkingLevel?:ModelThinkingLevel};

export function codexImages(model:Model<string>){
  return model.provider==='openai-codex' && model.api==='openai-codex-responses' &&
    model.baseUrl==='https://chatgpt.com/backend-api' && model.input.includes('image');
}

export function searchBackend(model:Model<string>) {
  if (model.provider==='openai-codex' && model.api==='openai-codex-responses' &&
      model.baseUrl==='https://chatgpt.com/backend-api') return 'Codex';
  if (model.provider==='deepseek' && /^https:\/\/api\.deepseek\.com(?:\/|$)/.test(model.baseUrl)) return 'DeepSeek';
}

export function defaultModel(settings:SettingsManager):Assignment {
  const provider=settings.getDefaultProvider()??'deepseek';
  return {provider,model:settings.getDefaultModel()??(provider==='deepseek'?'deepseek-flash':'')};
}

export function resolveAssignment(agents:AgentAssignments,role:AgentRole,defaults:Assignment):Assignment {
  const entry=agents[role];
  if(entry && 'provider' in entry)return entry;
  const parent=inheritFrom[role];
  const base=parent?resolveAssignment(agents,parent,defaults):defaults;
  return entry?{...base,thinkingLevel:entry.thinkingLevel}:base;
}

// Use the same capability list and fallback in the Pi window and at startup.
export function thinkingOptions(settings:SettingsManager,model:Model<string>){
  const levels=getSupportedThinkingLevels(model);
  const fallback=settings.getDefaultThinkingLevel();
  const saved=settings.getModelThinkingLevel(model.provider,model.id);
  const defaultLevel=levels.find(level=>level===fallback)??levels[0]??'off';
  const savedLevel=levels.find(level=>level===saved);
  return {levels,defaultLevel,savedLevel};
}

// Pot-specific role bindings live beside Pi settings, separate from the
// provider's credentials and Pi's global default for other clients.
export function readAssignments():AgentAssignments {
  const file=join(getAgentDir(),'pot-models.json');
  return existsSync(file)?agentAssignments.parse(JSON.parse(readFileSync(file,'utf8'))):{};
}

export async function saveAssignments(runtime:ModelRuntime,settings:SettingsManager,raw:unknown) {
  const assignments=agentAssignments.parse(raw);
  const defaults=defaultModel(settings);
  const available=new Map<string,Awaited<ReturnType<ModelRuntime['getAvailable']>>>();
  for(const role of agentRole.options){
    if(!assignments[role])continue;
    const entry=resolveAssignment(assignments,role,defaults);
    if(!runtime.getProvider(entry.provider))return false;
    if(!available.has(entry.provider))available.set(entry.provider,await runtime.getAvailable(entry.provider));
    const model=available.get(entry.provider)?.find(m=>m.id===entry.model);
    if(!model || ((role==='vision'||role==='detail') && !model.input.includes('image')))return false;
    if(role==='draw' && !codexImages(model))return false;
    if(entry.thinkingLevel && !getSupportedThinkingLevels(model).includes(entry.thinkingLevel))return false;
  }
  const dir=getAgentDir();
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file=join(dir,'pot-models.json');
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{
    writeFileSync(tmp,JSON.stringify(assignments,null,2)+'\n',{flag:'wx',mode:0o600});
    renameSync(tmp,file);
  } finally {rmSync(tmp,{force:true});}
  return true;
}
