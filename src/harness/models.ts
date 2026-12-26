import type { AvailabilityChange } from './models/bindings.js';
import type { AgentRole, PiSelection } from '../shared/model-contract.js';
import type { ModelTarget } from './contracts.js';
import { ModelExecutor, type Providers, type UsageEvent } from './models/executor.js';
import { createOutboundModel } from './models/outbound.js';
import { createChatModel } from './models/chat.js';
import { createContextModels } from './models/context.js';
import { createDrawingModel } from './models/drawing.js';
import { createResearchModel } from './models/research.js';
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
  readonly extractMention;
  readonly refreshProfile;
  readonly refreshGroup;
  readonly rankHistory;
  readonly reviseSearch;
  readonly researchTools;
  readonly drawingProvider;
  readonly drawingText;
  readonly describeImage;
  readonly inspectImage;
  readonly inspectAlbum;

  constructor(...args: [ModelExecutor] | ConstructorParameters<typeof ModelExecutor>) {
    const engine = args.length === 1 ? args[0] : new ModelExecutor(...args);
    this.engine = engine;
    this.ask = createChatModel(engine);
    this.checkOutbound = createOutboundModel(engine);
    this.researchTools = createResearchModel(engine);
    this.vision = createVisionModel(engine);
    this.describeImage = this.vision.describeImage;
    this.inspectImage = this.vision.inspectImage;
    this.inspectAlbum = this.vision.inspectAlbum;
    const drawing = createDrawingModel(engine);
    this.drawingProvider = drawing.drawingProvider;
    this.drawingText = drawing.drawingText;
    const context = createContextModels(engine);
    this.editPersonality = context.editPersonality;
    this.extractMention = context.extractMention;
    this.refreshProfile = context.refreshProfile;
    this.refreshGroup = context.refreshGroup;
    this.rankHistory = context.rankHistory;
    this.reviseSearch = context.reviseSearch;
  }

  get agentModels() {
    return this.engine.bindings.targets;
  }
  onProviderPaused(notify: () => void) {
    return this.onAvailability(state=>{if (state.retryInMs) notify();});
  }
  onAvailability(observer:(state:AvailabilityChange)=>void) {
    return this.engine.onAvailability(observer);
  }
  get pauses() { return this.engine.bindings.pauses; }
  get mainModelKey() {
    const {provider,model}=this.engine.assigned('main',this.engine.routes.main);
    return provider+'/'+model;
  }

  get ready() {
    return this.engine.ready;
  }
  get recovering() {
    return this.engine.bindings.recovering;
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
  refreshPi(selection: PiSelection, providers: Providers) {
    this.engine.refreshPi(selection, providers);
  }
  onUsage(observer: (event: UsageEvent) => void) {
    this.engine.onUsage(observer);
  }
  noteFailure(provider: ModelTarget['provider'], code: string) {
    this.engine.bindings.noteFailure(provider, code);
  }
}
