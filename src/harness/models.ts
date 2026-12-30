import type { AvailabilityChange } from './models/bindings.js';
import { modelKey,type AgentRole,type BridgeSelection } from '../shared/model-contract.js';
import type { BridgeRoutes } from '../shared/bridge-contract.js';
import type { ModelTarget } from './contracts.js';
import { ModelExecutor, type Providers, type UsageEvent } from './models/executor.js';
import { createOutboundModel } from './models/outbound.js';
import { createChatModel } from './models/chat.js';
import { createContextModels } from './models/context.js';
import { createDrawingModel } from './models/drawing.js';
import { createResearchModel } from './models/research.js';
import { createSpeechModel } from './models/speech.js';
import { createVisionModel } from './models/vision.js';

export type { UsageEvent };

// A provider refresh swaps the shared executor's targets. Existing agents
// keep their own contexts and still resolve the new provider on their next call.
export class ModelRouter {
  private readonly engine: ModelExecutor;
  private readonly vision: ReturnType<typeof createVisionModel>;
  readonly ask;
  readonly checkOutbound;
  readonly editPersonality;
  readonly refreshProfile;
  readonly refreshGroup;
  readonly rankHistory;
  readonly reviseSearch;
  readonly researchTools;
  readonly drawingProvider;
  readonly drawingText;
  readonly transcribe;
  readonly describeImage;
  readonly inspectImage;
  readonly inspectAlbum;

  constructor(...args: [ModelExecutor] | ConstructorParameters<typeof ModelExecutor>) {
    const engine = args.length === 1 ? args[0] : new ModelExecutor(...args);
    this.engine = engine;
    this.ask = createChatModel(engine);
    this.checkOutbound = createOutboundModel(engine);
    this.researchTools = createResearchModel(engine);
    this.transcribe = createSpeechModel(engine);
    this.vision = createVisionModel(engine);
    this.describeImage = this.vision.describeImage;
    this.inspectImage = this.vision.inspectImage;
    this.inspectAlbum = this.vision.inspectAlbum;
    const drawing = createDrawingModel(engine);
    this.drawingProvider = drawing.drawingProvider;
    this.drawingText = drawing.drawingText;
    const context = createContextModels(engine);
    this.editPersonality = context.editPersonality;
    this.refreshProfile = context.refreshProfile;
    this.refreshGroup = context.refreshGroup;
    this.rankHistory = context.rankHistory;
    this.reviseSearch = context.reviseSearch;
  }

  get agentModels() {
    return this.engine.targets;
  }
  onProviderPaused(notify: () => void) {
    return this.onAvailability(state=>{if (state.retryInMs) notify();});
  }
  onAvailability(observer:(state:AvailabilityChange)=>void) {
    return this.engine.onAvailability(observer);
  }
  get memoryRetryAt() { return this.engine.binding('memory').memoryRetryAt; }
  get pauses() { return this.engine.pauses; }
  get taskTarget() { return this.engine.assigned('task',this.engine.routes.main); }
  get taskModelKey() { return modelKey(this.taskTarget); }

  taskStep(input:Pick<import('./contracts.js').ModelRequest,'signal'|'cacheSessionId'|'system'|'content'|'taskSteps'|'tools'>,
      check:()=>void) {
    return this.engine.run({...this.engine.routes.main,maxTokens:1536},
      {...input,role:'task',timeoutMs:this.engine.config.timeoutMs},r=>r,
      {beforeAttempt:check,outputRetries:0});
  }

  get mainTarget() { return this.engine.assigned('main',this.engine.routes.main); }
  get mainModelKey() { return modelKey(this.mainTarget); }
  get mainToolsSupported() { return this.engine.binding('main').supportsTools('main'); }

  get ready() {
    return this.engine.ready;
  }
  get recovering() {
    return this.engine.recovering;
  }
  visionFor(id:string) {
    return createVisionModel(this.engine,id);
  }
  get visionCacheVersion() {
    return this.vision.visionCacheVersion();
  }
  visionSession(scope: string) {
    return this.engine.session('vision', scope);
  }
  roleReady(role: AgentRole) {
    return this.engine.roleReady(role);
  }
  availableModels(signal: AbortSignal) {
    return this.engine.availableModels(signal);
  }
  bindBridges(routes:BridgeRoutes) {
    this.engine.bindBridges(routes);
  }
  // Compatibility for pre-registry embedders.
  refreshPi(selection: BridgeSelection, providers: Providers) {
    this.engine.refresh(selection,providers);
  }
  onUsage(observer: (event: UsageEvent) => void) {
    this.engine.onUsage(observer);
  }
  noteFailure(provider: ModelTarget['provider'], code: string) {
    this.engine.bindings.noteFailure(provider, code);
  }
}
