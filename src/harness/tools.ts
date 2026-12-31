import { untilAborted } from '../shared/abort.js';
import { z } from 'zod';
import { BridgeError } from '../shared/errors.js';
import { maxTurnTools, toolSpecSchema, type ToolSpec, type ToolCall } from '../shared/tool-contract.js';
import { optionFields,type OptionField,type TurnData } from './turn-data.js';
import { permitted, type ToolPolicy, type PolicyModel } from './tool-policy.js';
export { permitted, toolModel, toolPolicy, type ToolPolicy } from './tool-policy.js';
import type { Message, Segment } from './contracts.js';
import type { Progress } from './delegations.js';
import type { Outcome } from './scheduler.js';
import { Providers } from './providers.js';

export const maxRegisteredTools = 64;
// A queued reply can go stale while the outbound reviewer is running.
// Keep these callbacks on the host, separate from transport segments.
export interface PreparedReply {
  segments: Segment[];
  beforeDelivery?: () => void;
  delivered?: () => void;
  // A private sentinel raised by beforeDelivery, never a transport error code.
  fallback?: {reason:Error; check:()=>void; prepare:(signal:AbortSignal,progress:Progress)=>Promise<Segment[]>};
}
export type ToolOutcome =
  | ({kind:'deliver'} & PreparedReply)
  | {kind:'feedback'; data:unknown}
  | {kind:'defer'; agentKey?:string;valid?:()=>boolean; name:string; acknowledgement:string; acceptUpdates?:boolean; run:(signal:AbortSignal,progress:Progress,execution?:import('./tasks/api.js').TaskExecution)=>Promise<Segment[]>}
  | {kind:'handled'; outcome:Outcome};

export interface ToolExecutionContext<A = object> {
  signal: AbortSignal;
  groupId: string;
  triggers: readonly Message[];
  allowed: () => boolean;
  host?: A;
}

export type ToolHandler<T,A = object> = (args:T, context:ToolExecutionContext<A>) => ToolOutcome | Promise<ToolOutcome>;
export interface ProviderSources {
  voice?: {readonly providerIds?:readonly string[]};
  drawings?: {providerIds():string[]};
  webAgent?: {providerIds():string[]};
}
export interface ToolDefinition<T,A = object> {
  providerIds?: (sources:ProviderSources)=>readonly string[];
  title?: string;
  agent?:{reuse:boolean};
  fields?:readonly OptionField[];
  name: string;
  description: string;
  schema: z.ZodType<T>;
  promptHint?: string;
  timeoutMs?: number;
  internal?: boolean;
  phases?: readonly ('initial'|'scheduled'|'followUp'|'schedule'|'verification')[];
  isAvailable?: (turn: TurnData) => boolean;
  // Opt in to a supplementary text block only after the native call
  // validates. The resulting arguments must still pass the same schema.
  withText?: (args:T, text:string) => unknown;
  validate?: (args:T, turn:TurnData) => boolean;
  execute: ToolHandler<T,A> | Providers<ToolHandler<T,A>>;
}

export interface Invocation<A = object> {
  name: string;
  active: () => boolean;
  registered?: () => boolean;
  invoke: (context:ToolExecutionContext<A>) => Promise<ToolOutcome>;
}

type Registered<A> = {
  spec: ToolSpec;
  title?:string;
  agent?:{reuse:boolean};
  fields?:readonly OptionField[];
  providers?: (sources:ProviderSources)=>readonly string[];
  hint?: string;
  internal: boolean;
  available: (input: TurnData, provider?:string) => boolean;
  bind: (call:ToolCall, input:TurnData, active:()=>boolean, provider?:string) => Invocation<A>;
};

export function invalidTool(): never {
  throw new BridgeError('INVALID_MAIN_SCHEMA','Tool not permitted for this turn or invalid arguments.');
}

// Binding is pure and may run inside a model retry. Execution is single-use,
// outside the retry boundary, and checks the same registration again.
export class ToolRegistry<A = object> {
  private readonly entries = new Map<string,Registered<A>>();

  register<T>(definition: ToolDefinition<T,A>) {
    const {name,description,schema,promptHint,timeoutMs} = definition;
    if (this.entries.has(name) || this.entries.size >= maxRegisteredTools) throw new Error('Duplicate tool or registry full.');
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000))
      throw new Error('Invalid tool timeout.');
    const {$schema,...parameters} = z.toJSONSchema(schema,{target:'draft-7',io:'input'});
    const spec = toolSpecSchema.parse({name,description,parameters});
    const backend=definition.execute;
    this.entries.set(name,{
      spec, fields:definition.fields, agent:definition.agent,title:definition.title, providers:definition.providerIds ??
        (backend instanceof Providers ? ()=>backend.ids() : undefined), hint:promptHint,internal:!!definition.internal, available: (input,provider)=>{
        if (definition.execute instanceof Providers && !definition.execute.has(provider ?? 'default')) return false;
        if (input.externalCheck)
          return !definition.internal && !!definition.phases?.includes('verification') && (definition.isAvailable?.(input)??true);
        if (definition.internal) return definition.isAvailable?.(input) ?? true;
        if (input.scheduleFeedback) {
          const {action,purpose}=input.scheduleFeedback;
          if (!input.scheduleEnabled || action!=='list' || !purpose || purpose==='list' ||
              name!=='schedule_'+purpose) return false;
        }
        const phase=input.scheduleFeedback ? 'schedule' : input.scheduled ? 'scheduled' : input.followUp ? 'followUp' : 'initial';
        return (definition.phases ?? ['initial']).includes(phase) && (definition.isAvailable?.(input) ?? true);
      },
      bind(call,input,active,provider) {
        const parsed=schema.safeParse(call.arguments);
        if (!parsed.success) invalidTool();
        let args=parsed.data;
        if (call.accompanyingText && definition.withText) {
          const combined=schema.safeParse(definition.withText(args,call.accompanyingText));
          if (combined.success) args=combined.data;
        }
        if (definition.validate?.(args,input) === false) invalidTool();
        let used=false;
        return {name,active,async invoke(context) {
          if (used) invalidTool();
          used=true;
          const deadline=(parent:AbortSignal)=>timeoutMs
            ? AbortSignal.any([parent,AbortSignal.timeout(timeoutMs)]) : parent;
          const guard=(signal:AbortSignal)=>{
            signal.throwIfAborted();
            if (!active()) invalidTool();
            if (!context.allowed() || context.groupId !== input.triggers[0]?.groupId)
              throw new BridgeError('QQ_DENIED','Tool permission revoked.');
          };
          const signal=deadline(context.signal);
          guard(signal);
          const execute=backend instanceof Providers ? backend.resolve(provider??'default') : backend;
          if (!execute) invalidTool();
          guard(signal);
          const result=await untilAborted(signal,()=>execute(args,{...context,signal,triggers:input.triggers}));
          if (result.kind !== 'handled') guard(signal);
          if (result.kind !== 'defer') return result;
          // The worker owns cancellation once admitted. Waiting for the
          // acknowledgement and the queue consumes none of its runtime.
          let started=false;
          return {...result,run:async (abort,progress,execution)=>{
            if (started) invalidTool();
            started=true;
            const worker=deadline(abort);
            guard(worker);
            const segments=await untilAborted(worker,()=>result.run(worker,(stage,web)=>{
              if (!worker.aborted && active() && context.allowed()) progress(stage,web);
            },execution));
            guard(worker);
            return segments;
          }};
        }};
      },
    });
    return this;
  }

  unregister(name:string) { return this.entries.delete(name); }

  names() { return [...this.entries.keys()]; }

  publicTools(policy:ToolPolicy,group:string,model:PolicyModel) {
    return [...this.entries.values()]
      .filter(entry=>!entry.internal && permitted(policy,group,entry.spec.name,model))
      .map(({spec,title})=>({name:spec.name,title:title??spec.name}));
  }

  agentDefaults():Record<string,boolean> {
    return Object.fromEntries([...this.entries].flatMap(([key,entry])=>entry.agent ? [[key,entry.agent.reuse]] : []));
  }

  titles() {
    return Object.fromEntries([...this.entries].map(([key,entry])=>[key,entry.title ?? key]));
  }

  providerChoices(sources:ProviderSources) {
    const choices:Record<string,string[]>=Object.create(null);
    for (const [name,entry] of this.entries) {
      if (entry.providers) choices[name]=[...entry.providers(sources)];
    }
    return choices;
  }

  resolve(input: TurnData, policy: ToolPolicy, model: PolicyModel | (()=>PolicyModel), internal=false) {
    // Preserve the grant phase even if a follow-up later adds web evidence
    // to the caller's draft. Registration and policy remain live.
    input={...input};
    const group=input.triggers[0]!.groupId;
    const eligible=(entry:Registered<A>)=>entry.internal===internal && (internal || (!input.textOnly && (!input.toolFeedback || !!input.externalCheck) && !input.web)) &&
      permitted(policy,group,entry.spec.name,typeof model==='function' ? model() : model) && entry.available(input,policy.providers[entry.spec.name]);
    const entries=[...this.entries.values()].filter(eligible);
    if (!internal && entries.length>maxTurnTools)
      throw new BridgeError('TOOL_LIMIT','Too many tools enabled for this turn.');
    const specs=entries.map(e=>e.spec);
    const fields=new Set(entries.flatMap(e=>e.fields??[]));
    const options=Object.fromEntries(optionFields.map(key=>[key,fields.has(key)?input[key]:undefined])) as Pick<TurnData,OptionField>;
    const providers=new Map(specs.map(s=>[s.name,policy.providers[s.name]]));
    return {
      options,
      specs:specs.length ? specs : undefined,
      hints:[...new Set(entries.flatMap(e=>e.hint ? [e.hint] : []))],
      has:(name:string)=>entries.some(e=>e.spec.name===name),
      bind:(call:ToolCall)=>{
        const entry=entries.find(e=>e.spec.name===call.name);
        if (!entry) invalidTool();
        const selected=providers.get(call.name);
        const registered=()=>this.entries.get(call.name)===entry && eligible(entry);
        return {...entry.bind(call,input,()=>registered() && policy.providers[call.name]===selected,selected),registered};
      },
    };
  }
}
