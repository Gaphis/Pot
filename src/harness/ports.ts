import type { ContextInput, decisionSchema } from './agents.js';
import type {
  Message,
  MemoryWriter,
  OutputAdapter,
  ProfileStore,
  SearchBackend,
  VoiceProvider,
  StickerProvider,
} from './contracts.js';
import type { imageSources, Detail, ImagePlan } from './image-query.js';
import type { GateHistory, Timeline } from './gate-history.js';
import type { CachedEcho, Original } from './repeat.js';
import type { ResearchTask, WebEvidence, WebProgress } from './web.js';
import type { ModelRouter } from './models.js';
import type { ScheduledTasks } from './scheduled-tasks.js';
import type { Task } from './scheduler.js';
import type { MessageStore } from './services.js';
import type { DrawAccess, PersonalityPermit } from './commands.js';
import type { DrawingQueues, DrawingProviders } from './drawings.js';

export interface GateSample {
  short?:boolean;
  scope: string;
  raw?: number;
  blocked?: 'declined'|'closed';
  kind: ContextInput['kind'];
}

export type ActivityPort=Pick<import('./activities.js').Activities,'get'|'list'|'act'>;
export type SchedulePort=Pick<ScheduledTasks,'execute'|'invoke'|'withdraw'|'withdrawLinked'>;
export type DocumentPort=Pick<import('./documents/store.js').SessionDocuments,
  'accepts'|'canRead'|'options'|'observe'|'withdraw'|'clear'|'confirm'|'check'|'generated'|'create'|'discard'|'read'>;

// Integrations supplied at the composition boundary. Each handler depends
// on a projection of this interface, never on the Harness itself.
export interface HarnessPorts {
  connectionBudget?:import('./tasks/connections.js').ConnectionBudget;
  ledger?:import('./tasks/ledger.js').JobStore;
  taskTypes?:readonly import('./tasks/api.js').TaskType[];
  models: Partial<Pick<ModelRouter,'memoryRetryAt'|'mainTarget'|'taskTarget'|'mainToolsSupported'>> & Pick<ModelRouter, 'taskStep'|'taskModelKey'|'mainModelKey' | 'ready' | 'availableModels' | 'roleReady' | 'ask' | 'drawingText' | 'refreshGroup' | 'rankHistory' | 'reviseSearch' | 'checkOutbound'>;
  onReview?: (code:Exclude<import('./models/outbound.js').ReviewVerdict,'allow'>|'unavailable') => void;
  activities?:ActivityPort;
  forwardFor?:(message:Message)=>import('../shared/tool-services.js').ForwardSource|undefined;
  schedules?:SchedulePort;
  onlineSince?: () => number;
  output: OutputAdapter;
  groupUsage?:(groupId:string)=>ReturnType<typeof import('./usage-report.js').groupUsage>|
    Promise<ReturnType<typeof import('./usage-report.js').groupUsage>>|undefined;
  notifyModelUnavailable?:(message:Message,signal:AbortSignal,reason?:'gate-output')=>Promise<void>;
  canSendMedia?:(kind:keyof import('./content/plugin.js').Senders)=>boolean;
  voice?: VoiceProvider;
  stickers?: StickerProvider;
  documents?:DocumentPort;
  onVoiceFallback?: (group: string, reason: string) => void;
  repeatImage?: Original;
  cachedEcho?: CachedEcho;
  messages?: MessageStore;
  archive?: Pick<import('./group-archive.js').GroupArchive, 'quote' | 'references' | 'groupProfile' | 'prepareGroup' | 'commitGroup' | 'withHistory'> &
    Partial<Pick<import('./group-archive.js').GroupArchive, 'lastRepeat'|'topicSources'|'historyGuard'>>;
  archivedImages?: (source: Message, digests: (string | undefined)[]) => Message | undefined;
  mainHistories?: Map<string, GateHistory>;
  gateHistories?: Map<string, GateHistory>;
  openHistory?: (groupId: string, role: Timeline) => GateHistory;
  search?: SearchBackend;
  web?: (group: string, query: string, signal: AbortSignal) => Promise<WebEvidence>;
  bindResearch?:(group:string,direct:boolean)=>import('./web.js').ResearchBinding;
  research?: (
    group: string,
    task: ResearchTask,
    signal: AbortSignal,
    progress: (value: WebProgress) => void,
    binding?:import('./web.js').ResearchBinding,
  ) => Promise<WebEvidence>;
  cardAvailable?:()=>boolean;
  readCard?: (group:string,url:string,signal:AbortSignal)=>ReturnType<import('./web.js').WebAgent['readCard']>;
  researchInChat?: boolean;
  researchAvailable?: (direct?:boolean)=>boolean;
  profiles?: ProfileStore;
  memory?: MemoryWriter;
  tools?: import('./main-tools.js').MainToolRegistry;
  draw?: DrawingProviders;
  drawings?: DrawingQueues;
  drawingImages?: {
    cachedDrawing(groupId: string, bytes: Buffer): string | undefined;
    bindDrawing(message: Message, bytes: Buffer): Promise<Prepare | undefined>;
  };
  inputReady?:(kind:'image'|'audio')=>boolean|undefined;
  detailReady?:()=>boolean;
  inspect?: (current: Message, plan: ImagePlan, signal: AbortSignal,sessionScope?:string) => Promise<Detail | undefined>;
  profileEnabled?: (groupId: string) => boolean;
  profileHint?: (message: Message) => void;
  onTask?: (task: Task) => void;
  onRepeatFailure?: (groupId:string) => void;
  onSkip?: (groupId: string, reason: 'QUEUE_FULL' | 'STALE_BATCH' | 'BATCH_LIMIT', count: number) => void;
  gateOnly?: (groupId: string) => string | undefined;
  personality?: (message: Message) => PersonalityPermit | undefined;
  canReply?: (groupId: string) => boolean;
  onProgress?: () => void;
  canDraw?: (groupId: string) => boolean;
  onTurnNote?: (note:string) => void;
  onSilent?:()=>void;
  onDecision?: (event: {
    reply: boolean; reason?: string; count: number; gateGroup?: string;
    interestScore?: number; threshold?: number;
    interest?: ContextInput['interest'];
    sample?: GateSample;
  }) => void;
}

export type Prepare = (message: Message, signal: AbortSignal) => Promise<void>;
export const maxWaiting = 32;

export interface Turn {
  inference?: (active:boolean)=>void;
  context: ContextInput;
  waitForMore?: () => boolean;
  access: ReadonlyMap<Message, DrawAccess>;
  repeated: (message: Message) => boolean;
}

export interface SelectedTurn extends Turn {
  trackReply: (message: Message) => void;
  last: Message;
  allowed: () => boolean;
  decision: ReturnType<typeof decisionSchema.parse>;
  suggest: (hints: number[] | undefined, ids: string[]) => void;
  sources: ReturnType<typeof imageSources>;
}
