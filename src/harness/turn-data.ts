import type { Detail, ImageOption } from './image-query.js';
import type { MentionContext } from './mention.js';
import type { WebEvidence } from './web.js';
import type { GateHistory } from './gate-history.js';
import type { ScheduleFeedback } from './timing.js';
import type { DrawAccess } from './commands.js';
import type { Evidence, Message, Trigger, TopicOption } from './contracts.js';
import type { InterestHint } from './topic-interest.js';

// Data that can affect tool availability or the serialized prompt. No execution services.
export interface TurnData {
  kind: Trigger;
  canDefer?: boolean;
  groupProfile?: string;
  historyEnabled?: boolean;
  fuzzyEnabled?: boolean;
  archivedQuotes?: (Omit<import('./group-archive.js').ArchivedQuote, 'images'> & {triggerId: string})[];
  toolHints?: string[];
  toolFeedback?: {name:string; data:unknown};
  interest?: InterestHint;
  lookupOffer?: string;
  gateHistory?: GateHistory;
  mainHistory?: GateHistory;
  triggers: Message[];
  recent?: Message[];
  evidence?: Evidence[];
  profile?: string;
  detail?: Detail;
  profileEnabled?: boolean;
  ragEnabled?: boolean;
  recentTopics?: TopicOption[];
  detailEnabled?: boolean;
  imageOptions?: ImageOption[];
  webEnabled?: boolean;
  shareEnabled?: boolean;
  researchEnabled?: boolean;
  directResearchOnly?: boolean;
  scheduleEnabled?: boolean;
  scheduleFeedback?: ScheduleFeedback;
  scheduled?: boolean;
  pendingTasks?: string[];
  mention?: MentionContext;
  followUp?: boolean;
  web?: WebEvidence;
  voiceEnabled?: boolean;
  drawEnabled?: boolean;
  unsupportedEdits?: number[];
  drawOptions?: { source: number; reference: DrawAccess['referenceKind'] | 'none' }[];
}
