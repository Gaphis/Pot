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
import type { Original } from './repeat.js';
import type { ResearchTask, WebEvidence, WebProgress } from './web.js';
import type { MentionAgent } from './mention.js';
import type { ModelRouter } from './models.js';
import type { ScheduledTasks } from './scheduled-tasks.js';
import type { Task } from './scheduler.js';
import type { MessageStore } from './services.js';
import type { DrawAccess, PersonalityPermit } from './commands.js';
import type { DrawingQueues, DrawingProviders } from './drawings.js';

// Integrations supplied at the composition boundary. Each handler depends
// on a projection of this interface, never on the Harness itself.
export interface HarnessPorts {
  models: Pick<ModelRouter, 'mainModelKey' | 'ready' | 'availableModels' | 'roleReady' | 'ask' | 'drawingText' | 'refreshGroup' | 'rankHistory' | 'reviseSearch' | 'checkOutbound'>;
  onReview?: (code:Exclude<import('./models/outbound.js').ReviewVerdict,'allow'>|'unavailable') => void;
  schedules?: ScheduledTasks;
  mentions?: MentionAgent;
  onlineSince?: () => number;
  output: OutputAdapter;
  notifyModelUnavailable?:(message:Message,signal:AbortSignal,reason?:'gate-output')=>Promise<void>;
  voice?: VoiceProvider;
  stickers?: StickerProvider;
  documents?:import('./documents/store.js').SessionDocuments;
  onVoiceFallback?: (group: string, reason: string) => void;
  repeatImage?: Original;
  messages?: MessageStore;
  archive?: Pick<import('./group-archive.js').GroupArchive, 'quote' | 'references' | 'groupProfile' | 'prepareGroup' | 'commitGroup' | 'withHistory'>;
  archivedImages?: (source: Message, digests: (string | undefined)[]) => Message | undefined;
  mainHistories?: Map<string, GateHistory>;
  gateHistories?: Map<string, GateHistory>;
  openHistory?: (groupId: string, role: Timeline) => GateHistory;
  search?: SearchBackend;
  web?: (group: string, query: string, signal: AbortSignal) => Promise<WebEvidence>;
  research?: (
    group: string,
    task: ResearchTask,
    signal: AbortSignal,
    progress: (value: WebProgress) => void,
  ) => Promise<WebEvidence>;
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
  inspect?: (current: Message, plan: ImagePlan, signal: AbortSignal) => Promise<Detail | undefined>;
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
  onDecision?: (event: {
    reply: boolean; reason?: string; count: number; gateGroup?: string;
    interestScore?: number; threshold?: number;
    interest?: ContextInput['interest'];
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
  // Delayed mentions keep their original read view, but receipts go to the live timeline.
  deferred?: { live: GateHistory; view: GateHistory };
  last: Message;
  allowed: () => boolean;
  decision: ReturnType<typeof decisionSchema.parse>;
  suggest: (hints: number[] | undefined, ids: string[]) => void;
  recentRefs?: string[];
  sources: ReturnType<typeof imageSources>;
}
