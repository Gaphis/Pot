import { randomUUID } from 'node:crypto';
import { BridgeError } from '../../shared/errors.js';
import { piTargetFor, type PiSelection, type AgentRole } from '../../shared/model-contract.js';
import type { Config, ModelProvider, ModelRequest, ModelResult, ModelTarget } from '../contracts.js';

export type Providers = Partial<Record<ModelTarget['provider'], ModelProvider>>;
export interface UsageEvent {
  role: ModelRequest['role'] | 'draw';
  task?: 'chat' | 'accepted' | 'finished' | 'full';
  routing?: 'first' | 'reused';
  target: ModelTarget;
  durationMs: number;
  failed: boolean;
  drawError?: string;
  attempt?: number;
  retryCause?: string;
  gateGroup?: string;
  usage?: ModelResult['usage'];
  historyPrefix?: ModelResult['historyPrefix'];
  voiceDeclared?: boolean;
}

interface RunOptions {
  task?: UsageEvent['task'];
  gateGroup?: string;
  record?: (usage?: ModelResult['usage']) => void;
  beforeAttempt?: (attempt: number) => void;
}

const outputErrors = new Set([
  'VOICE_CAPABILITY',
  'INVALID_MAIN_JSON',
  'INVALID_MAIN_SCHEMA',
  'INVALID_MODEL_OUTPUT',
  'PROFILE_INVALID',
  'EMPTY_RESPONSE',
  'INCOMPLETE',
]);

// Keep the original prefix, source selection and output limit. Never feed
// rejected text back into a prompt or forward it to a tool.
function corrected(request: ModelRequest, code: string): ModelRequest {
  const hint =
    code === 'VOICE_CAPABILITY'
      ? '上一条未发送。当前会话的语音由本机 QQ 宿主合成，无需安装额外插件。若愿意用语音回答，调用 reply_voice 并提供台词。也可以按人设选择文字或婉拒，不要虚构技术原因。'
      : code === 'INCOMPLETE'
      ? '上次超长，请压缩内容并完整输出。'
      : code === 'PROFILE_INVALID'
        ? '按约定输出完整 JSON。topic 和 text 只写归纳，evidence 中逐字核对摘录与编号。'
        : request.role === 'main'
          ? '只能调用本轮提供的一项工具并严格遵守参数格式，或输出合法回复 JSON，text 必须是非空字符串。'
          : request.role === 'interest'
            ? '只给有效 JSON，检查布尔字段和本批下标。'
            : request.role === 'detail'
              ? '只给有效 JSON，按图序核对字段和编号。'
              : '请按要求输出非空的简短结果。';
  const content =
    request.role === 'vision'
      ? request.content + ' ' + hint
      : request.content.slice(0, -1) + ',"outputRetry":' + JSON.stringify(hint) + '}';
  return { ...request, content };
}

export class ModelExecutor {
  readonly config: Config;
  readonly routes: Config['profiles'][string];
  private providers: Providers;
  private readonly observers = new Set<(event: UsageEvent) => void>();
  private readonly suspended = new Map<string, string>();
  // Roles without a timeline can still reuse routing. Only the opaque UUID
  // goes to Pi. Bound the index for installations with many member profiles.
  private readonly sessions = new Map<string, string>();
  private readonly seen = new Set<string>();

  routing(target: ModelTarget, id?: string) {
    if (!id || target.provider !== 'openai-codex') return;
    const mode = this.seen.has(id) ? ('reused' as const) : ('first' as const);
    this.seen.delete(id);
    this.seen.add(id);
    if (this.seen.size > 1024) this.seen.delete(this.seen.values().next().value!);
    return mode;
  }

  session(role: AgentRole | 'drawText', scope?: string, member?: string) {
    if (!scope) return undefined;
    const key = JSON.stringify([role, scope, member]);
    const id = this.sessions.get(key) ?? this.persistentSession?.(key) ?? randomUUID();
    this.sessions.delete(key);
    this.sessions.set(key, id);
    if (this.sessions.size > 512) this.sessions.delete(this.sessions.keys().next().value!);
    return id;
  }

  constructor(
    config: Config,
    profile: string,
    providers: Providers,
    log?: (event: UsageEvent) => void,
    private selection?: PiSelection,
    private readonly persistentSession?: (key: string) => string,
  ) {
    const routes = config.profiles[profile];
    if (!Object.hasOwn(config.profiles, profile) || !routes)
      throw new BridgeError('UNKNOWN_PROFILE', 'Unknown profile.');
    this.config = config;
    this.routes = routes;
    this.providers = providers;
    if (log) this.onUsage(log);
  }

  refreshPi(selection: PiSelection, providers: Providers) {
    this.selection = selection;
    this.providers = providers;
    // Only a fresh handshake for an available provider permits another attempt.
    for (const [id, provider] of Object.entries(providers)) {
      if (provider && provider.ready !== false) this.suspended.delete(id);
    }
  }

  get recovering() {
    return Object.values(this.providers).some((provider) => provider?.ready === false);
  }

  get ready() {
    if (this.selection) return this.roleReady('main') && this.roleReady('interest');
    return (
      !this.recovering &&
      Object.values(this.routes).every(
        ({ provider }) => !!this.providers[provider] && !this.suspended.has(provider),
      )
    );
  }

  roleReady(role: AgentRole) {
    if (!this.selection) return !this.recovering;
    const m = piTargetFor(this.selection, role);
    const provider = this.providers[m.provider];
    return (
      m.ready &&
      !!provider &&
      provider.ready !== false &&
      !this.suspended.has(m.provider) &&
      (!(role === 'vision' || role === 'detail') || m.images)
    );
  }

  assigned(role: AgentRole, fallback: ModelTarget): ModelTarget {
    if (!this.selection) return fallback;
    const { provider, model, reasoning } = piTargetFor(this.selection, role);
    return { provider, model, reasoning, maxTokens: fallback.maxTokens };
  }

  async availableModels(signal: AbortSignal) {
    const current = this.assigned('main', this.routes.main).model;
    const names = new Set<string>();
    for (const id of Object.keys(this.providers)) {
      const provider = this.providers[id];
      if (!provider || provider.ready === false || this.suspended.has(id)) continue;
      if (provider.listModels) {
        try {
          for (const name of await provider.listModels(id, signal)) names.add(name);
          continue;
        } catch {
          signal.throwIfAborted();
        }
      }
      // A provider without a catalog can only advertise its configured routes.
      for (const route of Object.values(this.routes)) if (route.provider === id) names.add(route.model);
    }
    names.add(current);
    return { current, names: [...names] };
  }

  onUsage(observer: (event: UsageEvent) => void) {
    this.observers.add(observer);
  }

  noteFailure(provider: ModelTarget['provider'], code: string) {
    if (code === 'INSUFFICIENT_BALANCE' || code === 'AUTH_FAILED') this.suspended.set(provider, code);
  }

  selected(role: AgentRole) {
    return this.selection && piTargetFor(this.selection, role);
  }

  provider(id: ModelTarget['provider']) {
    return this.providers[id];
  }

  isPaused(id: ModelTarget['provider']) {
    return this.suspended.has(id);
  }

  publish(event: UsageEvent) {
    for (const observer of this.observers) observer(event);
  }

  // The retry boundary is one inference and its pure validator. Dispatch,
  // history mutation, retrieval, persistence and delivery all remain outside.
  async run<T>(
    target: ModelTarget,
    original: ModelRequest,
    validate: (result: ModelResult, attempt: number) => T,
    options: RunOptions = {},
  ): Promise<T> {
    const { role, signal } = original;
    target = this.assigned(role, target);
    if (!this.roleReady(role)) throw new BridgeError('DISABLED', 'Pi agent unavailable.');
    const provider = this.providers[target.provider];
    if (!provider) throw new BridgeError('DISABLED', 'Provider disabled.');
    let retryCause: string | undefined;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const pause = this.suspended.get(target.provider);
      if (pause) throw new BridgeError(pause, 'Provider paused.');
      const request = retryCause ? corrected(original, retryCause) : original;
      options.beforeAttempt?.(attempt);
      const routing = this.routing(target, request.cacheSessionId);
      const started = performance.now();
      let usage: ModelResult['usage'];
      let historyPrefix: ModelResult['historyPrefix'];
      let voiceDeclared: boolean | undefined;
      let failure: unknown;
      let failed = true;
      try {
        const result = await provider.complete(request, target);
        usage = result.usage;
        historyPrefix = result.historyPrefix;
        if (request.tools?.some(t=>t.name==='reply_voice')) voiceDeclared=result.declaredTools?.includes('reply_voice');
        signal.throwIfAborted();
        if (result.toolCall && (result.text || !request.tools?.some(tool => tool.name === result.toolCall?.name)))
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool call.');
        if (!result.toolCall && !result.text?.trim()) throw new BridgeError('EMPTY_RESPONSE', 'Model returned empty output.');
        const value = validate(result, attempt);
        failed = false;
        return value;
      } catch (err) {
        failure = err;
        if (err instanceof BridgeError) {
          usage ??= err.usage;
          // An optional reviewer may use a different model on the same
          // provider. Its outage must not suspend the chat delivery path.
          if (role!=='outbound') this.noteFailure(target.provider, err.code);
        }
      } finally {
        options.record?.(usage);
        const event = {
          role,
          task: options.task,
          routing,
          target,
          failed,
          attempt,
          retryCause,
          gateGroup: options.gateGroup,
          durationMs: Math.round(performance.now() - started),
          ...(historyPrefix && {historyPrefix}),
          ...(voiceDeclared !== undefined && {voiceDeclared}),
          usage,
        };
        this.publish(event);
      }
      signal.throwIfAborted();
      if (
        role === 'outbound' ||
        role === 'mention' ||
        role === 'personality' ||
        original.webSearch ||
        !(failure instanceof BridgeError) ||
        !outputErrors.has(failure.code) ||
        attempt > (this.config.outputRetries ?? 1)
      )
        throw failure;
      retryCause = failure.code;
    }
  }
}
