import type { Detail, ImageOption } from './image-query.js';
import type { WebEvidence } from './web.js';
import type { GateHistory } from './gate-history.js';
import type { ScheduleFeedback } from './timing.js';
import type { DrawAccess } from './commands.js';
import type { Evidence, Message, Trigger, TopicOption } from './contracts.js';
import type { InterestHint } from './topic-interest.js';

// Only approved, model-safe option lists may be requested by a tool.
// Missing grants remove the corresponding tail field on every turn.
export const optionFields=['activities','taskTypes','taskRecords','taskRecordCount','imageOptions','recentTopics','mentionOptions',
  'profileMention','stickerMoods','drawOptions'] as const;
export type OptionField=typeof optionFields[number];

// Data that can affect tool availability or the serialized prompt. No execution services.
export interface TurnData {
  kind: Trigger;
  canDefer?: boolean;
  attentionNote?: string;
  privateTurn?: {canDefer:boolean;threshold:number};
  recentAmbient?: import('./chat/ambient.js').AmbientRow[];
  contextPins?:string[];
  linkedContext?: import('./chat/ambient.js').AmbientRow[];
  lookupSupplements?:string[];
  groupProfile?: string;
  historyEnabled?: boolean;
  fuzzyEnabled?: boolean;
  topicEnabled?: boolean;
  forwardEnabled?:boolean;
  activities?:ReturnType<import('./activities.js').Activities['list']>;
  externalCheck?:boolean;
  archivedQuotes?: import('./quote-context.js').TurnQuote[];
  toolHints?: string[];
  toolFeedback?: {name:string; data:unknown};
  interest?: InterestHint;
  gateHistory?: GateHistory;
  mainHistory?: GateHistory;
  triggers: Message[];
  recent?: Message[];
  evidence?: Evidence[];
  profile?: string;
  detail?: Detail;
  profileEnabled?: boolean;
  profileLookup?: boolean;
  profileRead?: boolean;
  profileMention?: boolean;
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
  taskRecordCount?:number;
  taskRecords?:{index:number;tool:string;state:string;delivery:string;available:boolean;updated:number}[];
  taskTypes?:{id:string;description:string}[];
  followUp?: boolean;
  textOnly?: boolean;
  web?: WebEvidence;
  voiceEnabled?: boolean;
  mentionOptions?:{source:number;mentioned?:true}[];
  stickerEnabled?: boolean;
  documentEnabled?:boolean;
  documentReadEnabled?:boolean;
  documentSendEnabled?:boolean;
  documentOptions?:import('../shared/documents.js').DocumentOption[];
  stickerMoods?: string[];
  drawEnabled?: boolean;
  unsupportedEdits?: number[];
  drawOptions?: { source: number; reference: DrawAccess['referenceKind'] | 'none' }[];
}
