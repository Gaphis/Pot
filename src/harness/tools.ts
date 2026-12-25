import { z } from 'zod';
import { BridgeError, maxTurnTools, toolName, toolSpecSchema, type ToolSpec, type ToolCall } from '../bridge/protocol.js';
import type { ContextInput } from './agents.js';
import type { Message, Segment } from './contracts.js';
import type { Progress } from './delegations.js';
import type { Outcome } from './scheduler.js';
import { Providers } from './providers.js';

export const maxRegisteredTools = 64;
const rule = z.strictObject({
  allow: z.array(toolName).optional(),
  deny: z.array(toolName).optional(),
});
export const toolPolicy = z.strictObject({
  outboundReview: z.boolean().optional(),
  providers: z.record(toolName,z.string().min(1).max(160)).default({}),
  disabled: z.array(toolName).default([]),
  byGroup: z.record(z.string().min(1).max(128), rule).default({}),
  byModel: z.record(z.string().min(1).max(512), rule).default({}),
}).prefault({});
export type ToolPolicy = z.infer<typeof toolPolicy>;
export function permitted(policy: ToolPolicy, group: string, name: string, model?: string) {
  const rules = [policy.byGroup[group], model ? policy.byModel[model] : undefined];
  return !policy.disabled.includes(name) && rules.every(r => !r?.deny?.includes(name) && (!r?.allow || r.allow.includes(name)));
}

export type ToolOutcome =
  | {kind:'deliver'; segments:Segment[]}
  | {kind:'feedback'; data:unknown}
  | {kind:'defer'; name:string; acknowledgement:string; run:(signal:AbortSignal,progress:Progress)=>Promise<Segment[]>}
  | {kind:'handled'; outcome:Outcome};

export interface ToolExecutionContext<A = object> {
  signal: AbortSignal;
  groupId: string;
  triggers: readonly Message[];
  allowed: () => boolean;
  actions: Partial<A>;
}

export type ToolHandler<T,A = object> = (args:T, context:ToolExecutionContext<A>) => ToolOutcome | Promise<ToolOutcome>;
export interface ToolDefinition<T,A = object> {
  name: string;
  description: string;
  schema: z.ZodType<T>;
  promptHint?: string;
  timeoutMs?: number;
  internal?: boolean;
  phases?: readonly ('initial'|'scheduled'|'followUp'|'schedule')[];
  isAvailable?: (turn: ContextInput) => boolean;
  validate?: (args:T, turn:ContextInput) => boolean;
  execute: ToolHandler<T,A> | Providers<ToolHandler<T,A>>;
}

export interface Invocation<A = object> {
  name: string;
  active: () => boolean;
  invoke: (context:ToolExecutionContext<A>) => Promise<ToolOutcome>;
}

type Registered<A> = {
  spec: ToolSpec;
  hint?: string;
  internal: boolean;
  available: (input: ContextInput, provider?:string) => boolean;
  bind: (args:unknown, input:ContextInput, active:()=>boolean, provider?:string) => Invocation<A>;
};

export function invalidTool(): never {
  throw new BridgeError('INVALID_MAIN_SCHEMA','Tool not permitted for this turn or invalid arguments.');
}

// Cancellation must release the host even if an extension ignores its signal.
// Observe late rejections, discard late results and never replay side effects.
function bounded<T>(signal:AbortSignal, start:()=>T|Promise<T>):Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve,reject)=>{
    const stop=()=>reject(signal.reason);
    signal.addEventListener('abort',stop,{once:true});
    try {
      Promise.resolve(start()).then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop));
    } catch (error) {
      signal.removeEventListener('abort',stop);
      reject(error);
    }
  });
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
    this.entries.set(name,{
      spec, hint:promptHint,internal:!!definition.internal, available: (input,provider)=>{
        if (definition.execute instanceof Providers && !definition.execute.has(provider ?? 'default')) return false;
        if (definition.internal) return definition.isAvailable?.(input) ?? true;
        if (input.scheduleFeedback) {
          const {action,purpose}=input.scheduleFeedback;
          if (!input.scheduleEnabled || action!=='list' || !purpose || purpose==='list' ||
              name!=='schedule_'+purpose) return false;
        }
        const phase=input.scheduleFeedback ? 'schedule' : input.scheduled ? 'scheduled' : input.followUp ? 'followUp' : 'initial';
        return (definition.phases ?? ['initial']).includes(phase) && (definition.isAvailable?.(input) ?? true);
      },
      bind(raw,input,active,provider) {
        const execute=definition.execute instanceof Providers
          ? definition.execute.resolve(provider ?? 'default') : definition.execute;
        if (!execute) invalidTool();
        const args=schema.safeParse(raw);
        if (!args.success || definition.validate?.(args.data,input) === false) invalidTool();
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
          const result=await bounded(signal,()=>execute(args.data,{...context,signal,triggers:input.triggers}));
          if (result.kind !== 'handled') guard(signal);
          if (result.kind !== 'defer') return result;
          // The worker owns cancellation once admitted. Waiting for the
          // acknowledgement and the queue consumes none of its runtime.
          let started=false;
          return {...result,run:async (abort,progress)=>{
            if (started) invalidTool();
            started=true;
            const worker=deadline(abort);
            guard(worker);
            const segments=await bounded(worker,()=>result.run(worker,(stage,web)=>{
              if (!worker.aborted && active() && context.allowed()) progress(stage,web);
            }));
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

  resolve(input: ContextInput, policy: ToolPolicy, model: string | (()=>string), internal=false) {
    const group=input.triggers[0]!.groupId;
    const eligible=(entry:Registered<A>)=>entry.internal===internal && (internal || (!input.toolFeedback && !input.web)) &&
      permitted(policy,group,entry.spec.name,typeof model==='function' ? model() : model) && entry.available(input,policy.providers[entry.spec.name]);
    const entries=[...this.entries.values()].filter(eligible);
    if (!internal && entries.length>maxTurnTools)
      throw new BridgeError('TOOL_LIMIT','Too many tools enabled for this turn.');
    const specs=entries.map(e=>e.spec);
    const providers=new Map(specs.map(s=>[s.name,policy.providers[s.name]]));
    return {
      specs:specs.length ? specs : undefined,
      hints:[...new Set(entries.flatMap(e=>e.hint ? [e.hint] : []))],
      has:(name:string)=>entries.some(e=>e.spec.name===name),
      bind:(call:ToolCall)=>{
        const entry=entries.find(e=>e.spec.name===call.name);
        if (!entry) invalidTool();
        const selected=providers.get(call.name);
        return entry.bind(call.arguments,input,()=>this.entries.get(call.name)===entry &&
          eligible(entry) && policy.providers[call.name]===selected,selected);
      },
    };
  }
}
