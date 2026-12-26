import { BridgeError, type TransportFailure } from '../../shared/errors.js';
import { agentRole, piTargetFor, type AgentRole, type PiSelection } from '../../shared/model-contract.js';
import type { Config, ModelProvider, ModelTarget } from '../contracts.js';

export type Providers = Partial<Record<string, ModelProvider>>;
export interface AvailabilityChange {
  provider: string;
  code: string;
  retryInMs: number;
}

type Routes = Config['profiles'][string];

// A handshake owns its provider map and its own failure state. Old calls may
// finish after rotation, but their failures cannot pause a new connection.
export class ModelBindings {
  readonly targets?: Readonly<Record<AgentRole,ReturnType<typeof piTargetFor>>>;
  private readonly providers: Providers;
  private readonly paused = new Map<string, {code:string;retryAt:number;timer:NodeJS.Timeout}>();
  private retired=false;

  constructor(
    private readonly routes: Routes,
    providers: Providers,
    selection?: PiSelection,
    private readonly changed?: (source: ModelBindings, state: AvailabilityChange) => void,
  ) {
    this.providers = { ...providers };
    if (selection) {
      const targets = {} as Record<AgentRole,ReturnType<typeof piTargetFor>>;
      for (const role of agentRole.options) targets[role] = Object.freeze({...piTargetFor(selection,role)});
      this.targets = Object.freeze(targets);
    }
  }

  provider(id: string) {
    return Object.hasOwn(this.providers, id) ? this.providers[id] : undefined;
  }

  selected(role: AgentRole) {
    return this.targets?.[role];
  }

  assigned(role: AgentRole, fallback: ModelTarget): ModelTarget {
    const selected = this.selected(role);
    if (!selected) return fallback;
    const {provider, model, reasoning} = selected;
    return {provider, model, reasoning, maxTokens: fallback.maxTokens};
  }

  get recovering() {
    return Object.values(this.providers).some(p => p?.ready === false);
  }

  get pauses() {
    return Array.from(this.paused,([provider,{code,retryAt}])=>({provider,code,retryAt}));
  }

  private usable(id: string) {
    const provider = this.provider(id);
    return !!provider && provider.ready !== false && !this.paused.has(id);
  }

  get ready() {
    if (this.targets) return this.roleReady('main') && this.roleReady('interest');
    return Object.values(this.routes).every(route => this.usable(route.provider));
  }

  roleReady(role: AgentRole) {
    const selected = this.selected(role);
    if (selected) return selected.ready && this.usable(selected.provider) &&
      ((role !== 'vision' && role !== 'detail') || selected.images);
    // Legacy configurations have four routes. Original image requests
    // always use the legacy DeepSeek vision adapter.
    switch (role) {
      case 'vision': case 'detail': return this.usable('deepseek');
      case 'mention': case 'compact': case 'outbound': return this.usable(this.routes.interest.provider);
      case 'rag': case 'memory': case 'interest': return this.usable(this.routes[role].provider);
      case 'draw': return false;
      default: return this.usable(this.routes.main.provider);
    }
  }

  require(role: AgentRole, id: string) {
    const code = this.paused.get(id)?.code;
    if (code) throw new BridgeError(code, 'Provider paused.');
    const provider = this.provider(id);
    if (!provider || provider.ready === false || !this.roleReady(role))
      throw new BridgeError('DISABLED', 'Model role unavailable.');
    return provider;
  }

  // A pause never grants send permission. Expiry only reopens admission for
  // future work; it does not send a probe, replay a turn or confirm recovery.
  noteFailure(provider:string, code:string, transport?:TransportFailure, role?:AgentRole) {
    if (this.retired) return;
    let retryInMs=0;
    if (code==='AUTH_FAILED' || code==='NO_KEY') retryInMs=60_000;
    else if (code==='INSUFFICIENT_BALANCE') retryInMs=300_000;
    else if (role==='main' || role==='interest') {
      if (code==='RATE_LIMITED') retryInMs=Math.max(15_000,transport?.retryAfterMs ?? 0);
      else if (transport?.retryable && (transport.kind==='network' || transport.kind==='overload'))
        retryInMs=Math.max(10_000,transport.retryAfterMs ?? 0);
    }
    if (!retryInMs) return;
    const retryAt=Date.now()+retryInMs;
    const previous=this.paused.get(provider);
    if (previous) {
      // Concurrent failures can report different Retry-After values.
      if (previous.retryAt>=retryAt) return;
      clearTimeout(previous.timer);
    }
    const timer=setTimeout(()=>{
      if (this.retired || this.paused.get(provider)?.timer!==timer) return;
      this.paused.delete(provider);
      this.changed?.(this,{provider,code,retryInMs:0});
    },retryInMs);
    timer.unref();
    this.paused.set(provider,{code,retryAt,timer});
    this.changed?.(this,{provider,code,retryInMs});
  }

  retire() {
    this.retired=true;
    for (const {timer} of this.paused.values()) clearTimeout(timer);
    this.paused.clear();
  }

  async availableModels(signal: AbortSignal) {
    const current = this.assigned('main', this.routes.main).model;
    const names = new Set<string>();
    for (const [id,provider] of Object.entries(this.providers)) {
      if (!provider || !this.usable(id)) continue;
      signal.throwIfAborted();
      if (provider.listModels) {
        try {
          const models=await provider.listModels(id, signal);
          signal.throwIfAborted();
          for (const name of models) names.add(name);
          continue;
        } catch {
          signal.throwIfAborted();
        }
      }
      for (const route of Object.values(this.targets ?? this.routes)) {
        if (route.provider === id && (!('ready' in route) || route.ready)) names.add(route.model);
      }
    }
    names.add(current);
    return {current,names:[...names]};
  }
}

// Async tools outlive the turn that selected them. A replacement Pi worker
// can serve a queued task only if the assigned model and capability still match.
export function bindTool(engine: {readonly bindings:ModelBindings; readonly routes:Routes}, role:'web'|'draw') {
  const target = engine.bindings.assigned(role, engine.routes.main);
  const provider = engine.bindings.provider(target.provider);
  if (!provider) return;
  const selected = engine.bindings.selected(role);
  const matches = (current:ModelBindings) => {
    const next = current.assigned(role,engine.routes.main);
    const info = current.selected(role);
    return next.provider === target.provider && next.model === target.model &&
      current.provider(next.provider) === provider && next.reasoning === target.reasoning &&
      (role === 'draw' ? !!info?.imageGeneration : selected?.search === info?.search);
  };
  const available = () => matches(engine.bindings) && engine.bindings.roleReady(role);
  const acquire = (signal:AbortSignal) => {
    signal.throwIfAborted();
    const current = engine.bindings;
    if (!matches(current)) throw new BridgeError('TOOL_POLICY_CHANGED','Tool model changed.');
    current.require(role,target.provider);
    return current;
  };
  return {target,provider,selected,available,acquire};
}
