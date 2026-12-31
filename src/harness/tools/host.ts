import type { GateHistory } from '../gate-history.js';
import type { Message, Segment, VoiceProvider, StickerProvider } from '../contracts.js';
import type { DrawAccess, DrawingRequest } from '../commands.js';
import type { GroupArchive } from '../group-archive.js';
import type { HistoryHit } from '../history-search.js';
import type { TurnData } from '../turn-data.js';
import type { Delegations } from '../delegations.js';
import type { Outcome } from '../scheduler.js';
import type { ScheduleTool } from '../timing.js';
import type { ResearchTask, WebAgent } from '../web.js';
import { invalidTool, type ToolOutcome, type ToolRegistry } from '../tools.js';

type Send = (segments:Segment[], signal:AbortSignal, sequence?:1|2, replyToId?:string,beforeDelivery?:()=>void,commit?:()=>void)=>Promise<void>;
interface ToolTurn {
  context:TurnData;
  last:Message;
  access:ReadonlyMap<Message,DrawAccess>;
  trackReply:(message:Message)=>void;
}

export interface LookupHost {
  readonly turn: ToolTurn;
  readonly ports: {
    archive?:Pick<GroupArchive,'withHistory'> & Partial<Pick<GroupArchive,'topicSources'|'historyGuard'>>;
    prepareProfileRead?:(target:string)=>import('../profile-read.js').ProfileReadPlan;
    lookupProfile?:(topic:string)=>string[] | undefined;
    readCard?:(group:string,url:string,signal:AbortSignal)=>ReturnType<WebAgent['readCard']>;
    rankHistory:(query:string,hits:HistoryHit[],limit:number,signal:AbortSignal)=>Promise<HistoryHit[]>;
  };
  readonly view: () => GateHistory;
  readonly answer: (timeline:GateHistory, name:string, data:unknown, signal:AbortSignal)=>Promise<Segment[]>;
  readonly check: (name:string, signal:AbortSignal)=>void;
}

export type LookupRequest={
  image?:Exclude<import('../image-query.js').ImageHint,string|null|undefined>;
  memory:boolean;
  refs?:string[];
  acknowledgement:string;
};

export type ChatHost = LookupHost & {
  phase:'initial';
  prepareTask:(type:string)=>{valid:()=>boolean};
  controlTask:(index:number,action:'cancel'|'result'|'list')=>ToolOutcome;
  sourceIds:string[];
  history:GateHistory;
  live:GateHistory;
  send:Send;
  active:()=>boolean;
  eligible:(task:ResearchTask)=>boolean;
  delegate:(name:string,ack:string,task?:ResearchTask)=>Promise<Outcome>;
  lookup:(request:LookupRequest)=>Promise<Outcome>;
  voice?:VoiceProvider;
  stickers?:StickerProvider;
  activities?:import('../activities.js').Activities;
  forward?:import('../../shared/tool-services.js').ForwardSource;
  documents?:import('../documents/store.js').SessionDocuments;
  canSendDocument?:()=>boolean;
  onVoiceFallback?:(group:string,reason:string)=>void;
  submitDrawing:(request:DrawingRequest,access:DrawAccess|undefined,signal:AbortSignal,timestamp:number,
    delivery:{ack:string;history:GateHistory;mode:'generate'|'edit';trackReply:ToolTurn['trackReply']})=>Promise<Outcome>;
  schedule?:(sender:Message,task:ScheduleTool,context:TurnData,history:GateHistory,signal:AbortSignal,allowed:()=>boolean)=>Promise<string>;
  speak:Delegations['speak'];
};

// A follow-up gets a frozen view and cannot schedule, speak or start a drawing.
// A timed invocation has no access to current chat history.
type Research = {research:(task:ResearchTask)=>Promise<Outcome>};
export type ToolHost = ChatHost
  | {phase:'activity';activities:import('../activities.js').Activities}
  | {phase:'watch';fetch:import('../../shared/web-contract.js').PageFetch}
  | {phase:'verification';turn:ToolTurn;verify:(query:string,task:string|undefined,signal:AbortSignal)=>Promise<unknown>}
  | (LookupHost & Research & {
      phase:'followUp'; stickers?:StickerProvider; active:()=>boolean;
      textOnly:(signal:AbortSignal)=>Promise<Segment[]>;
    })
  | (Research & {phase:'scheduled'})
  | {phase:'schedule'; commit:(tool:ScheduleTool)=>Promise<Outcome>}
  | {phase:'internal'; run:()=>Promise<Outcome>};

export type MainToolRegistry = ToolRegistry<ToolHost>;

export function chat(host?:ToolHost):ChatHost {
  if (host?.phase!=='initial') invalidTool();
  return host;
}

export function lookup(host?:ToolHost):LookupHost {
  if (host?.phase!=='initial' && host?.phase!=='followUp') invalidTool();
  return host;
}

export async function handled(work:Promise<Outcome>):Promise<ToolOutcome> {
  return {kind:'handled',outcome:await work};
}
