import { BridgeError, type TransportFailure } from '../../shared/errors.js';
import { agentRole, targetFor, type AgentRole, type BridgeSelection } from '../../shared/model-contract.js';
import type { Config, ModelProvider, ModelTarget } from '../contracts.js';

export type Providers = Partial<Record<string, ModelProvider>>;
export interface AvailabilityChange {
  provider: string;
  bridge?: string;
  model?: string;
  code: string;
  retryInMs: number;
}

type Routes = Config['profiles'][string];

const rateLimitDelay = (detail?:TransportFailure) => Math.max(15_000,detail?.retryAfterMs ?? 0);

// A handshake owns its provider map and its own failure state. Old calls may
// finish after rotation, but their failures cannot pause a new connection.
export class ModelBindings {
  readonly targets?: Readonly<Record<AgentRole,ReturnType<typeof targetFor>>>;
  private readonly providers: Providers;
  private readonly paused = new Map<string, {
    provider:string;model?:string;code:string;retryAt:number;timer:NodeJS.Timeout;
  }>();
  private retired=false;
  // Admission only. A transient retry must not pause other interactive roles.
  private memoryUntil=0;
  get memoryRetryAt() { return this.memoryUntil; }

  noteBackoff(provider:string,code:string,detail?:TransportFailure,retryMs?:number) {
    if (this.retired || (code!=='RATE_LIMITED' && detail?.kind!=='rate_limit' && detail?.status!==429)) return;
    if (provider!==this.assigned('memory',this.routes.memory).provider) return;
    this.memoryUntil=Math.max(this.memoryUntil,Date.now()+(retryMs ?? rateLimitDelay(detail)));
  }

  constructor(
    private readonly routes: Routes,
    providers: Providers,
    selection?: BridgeSelection,
    private readonly changed?: (source: ModelBindings, state: AvailabilityChange) => void,
    readonly bridge?:string,
  ) {
    this.providers = { ...providers };
    if (selection) {
      const targets = {} as Record<AgentRole,ReturnType<typeof targetFor>>;
      for (const role of agentRole.options) targets[role] = Object.freeze({...targetFor(selection,role),...(bridge && {bridge})});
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
    return {provider, model, reasoning, maxTokens: fallback.maxTokens,...(this.bridge && {bridge:this.bridge})};
  }

  get recovering() {
    return Object.values(this.providers).some(p => p?.ready === false);
  }

  get pauses() {
    return Array.from(this.paused.values(),({provider,model,code,retryAt})=>({provider,model,code,retryAt}));
  }

  private pause(provider:string,model?:string) {
    return this.paused.get(model ? 'model:'+provider+'/'+model : 'provider:'+provider);
  }

  private usable(id: string, model?:string) {
    const provider = this.provider(id);
    return !!provider && provider.ready !== false && !this.pause(id) && (!model || !this.pause(id,model));
  }

  admitted(role:AgentRole) {
    const target=this.selected(role);
    return !!target?.ready && this.usable(target.provider);
  }

  get ready() {
    // A model-specific cooldown must not revoke the conversation or suspend
    // unrelated roles. Individual admission remains guarded by roleReady().
    if (this.targets) {
      const main=this.selected('main'),interest=this.selected('interest');
      return !!main?.ready && !!interest?.ready &&
        this.usable(main.provider) && this.usable(interest.provider);
    }
    return Object.values(this.routes).every(route => this.usable(route.provider));
  }

  supportsTools(role:AgentRole) {
    return this.selected(role)?.tools!==false;
  }

  unavailableReason(role:AgentRole) {
    const target=this.selected(role);
    if (!target) return;
    if (!target.ready) return 'unconfigured';
    if (this.pause(target.provider) || this.pause(target.provider,target.model)) return 'paused';
    if (!this.usable(target.provider,target.model)) return 'offline';
    if (role==='task' && !this.supportsTools(role)) return 'tools';
    if (role==='stt' && target.audioInput===false) return 'audio';
    if ((role==='vision' || role==='detail') && !target.images) return 'images';
    if (role==='draw' && this.bridge && (!target.imageGeneration || !this.provider(target.provider)?.generate)) return 'drawing';
  }

  roleReady(role: AgentRole) {
    if (this.selected(role)) return this.unavailableReason(role)===undefined;
    // Legacy configurations have four routes. Original image requests
    // always use the legacy DeepSeek vision adapter.
    switch (role) {
      case 'vision': case 'detail': return this.usable('deepseek');
      case 'compact': case 'outbound':
        return this.usable(this.routes.interest.provider,this.routes.interest.model);
      case 'rag': case 'memory': case 'interest':
        return this.usable(this.routes[role].provider,this.routes[role].model);
      case 'stt': case 'draw': return false;
      default: return this.usable(this.routes.main.provider,this.routes.main.model);
    }
  }

  require(role: AgentRole, id: string, model?:string) {
    const code = this.pause(id)?.code ?? (model && this.pause(id,model)?.code);
    if (code) throw new BridgeError(code, 'Provider paused.');
    const provider = this.provider(id);
    if (!provider || provider.ready === false || !this.roleReady(role))
      throw new BridgeError('DISABLED', 'Model role unavailable.');
    return provider;
  }

  // A pause never grants send permission. Expiry only reopens admission for
  // future work; it does not send a probe, replay a turn or confirm recovery.
  noteFailure(provider:string, code:string, transport?:TransportFailure, role?:AgentRole, model?:string) {
    if (this.retired) return;
    this.noteBackoff(provider,code,transport);
    let retryInMs=0;
    let modelScoped=false;
    if (code==='AUTH_FAILED' || code==='NO_KEY') retryInMs=60_000;
    else if (code==='INSUFFICIENT_BALANCE') retryInMs=300_000;
    else if (code==='RATE_LIMITED') {
      retryInMs=rateLimitDelay(transport);
      modelScoped=!!model;
    } else if (transport?.retryable && (transport.kind==='overload' || transport.kind==='api_error')) {
      retryInMs=Math.max(10_000,transport.retryAfterMs ?? 0);
      modelScoped=!!model;
    } else if ((role==='main' || role==='interest') &&
        transport?.retryable && transport.kind==='network')
      retryInMs=Math.max(10_000,transport.retryAfterMs ?? 0);
    if (!retryInMs) return;
    const pausedModel=modelScoped ? model : undefined;
    const key=pausedModel ? 'model:'+provider+'/'+pausedModel : 'provider:'+provider;
    const retryAt=Date.now()+retryInMs;
    const previous=this.paused.get(key);
    if (previous) {
      // Concurrent failures can report different Retry-After values.
      if (previous.retryAt>=retryAt) return;
      clearTimeout(previous.timer);
    }
    const timer=setTimeout(()=>{
      if (this.retired || this.paused.get(key)?.timer!==timer) return;
      this.paused.delete(key);
      this.changed?.(this,{provider,model:pausedModel,code,retryInMs:0});
    },retryInMs);
    timer.unref();
    this.paused.set(key,{provider,model:pausedModel,code,retryAt,timer});
    this.changed?.(this,{provider,model:pausedModel,code,retryInMs});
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

// Async tools outlive the turn that selected them. A replacement worker
// can serve a queued task only if the assigned model and capability still match.
export function bindTool(engine: {binding(role:AgentRole):ModelBindings; readonly routes:Routes}, role:'web'|'draw') {
  const target = engine.binding(role).assigned(role, engine.routes.main);
  const provider = engine.binding(role).provider(target.provider);
  if (!provider) return;
  const selected = engine.binding(role).selected(role);
  const matches = (current:ModelBindings) => {
    const next = current.assigned(role,engine.routes.main);
    const info = current.selected(role);
    return next.bridge === target.bridge && next.provider === target.provider && next.model === target.model &&
      current.provider(next.provider) === provider && next.reasoning === target.reasoning &&
      (role === 'draw' ? !!info?.imageGeneration && selected?.drawingPlugin===info.drawingPlugin :
        selected?.search === info?.search && selected?.searchPlugin===info?.searchPlugin);
  };
  const available = () => matches(engine.binding(role)) && engine.binding(role).roleReady(role);
  const acquire = (signal:AbortSignal) => {
    signal.throwIfAborted();
    const current = engine.binding(role);
    if (!matches(current)) throw new BridgeError('TOOL_POLICY_CHANGED','Tool model changed.');
    current.require(role,target.provider,target.model);
    return current;
  };
  return {target,provider,selected,available,acquire};
}
