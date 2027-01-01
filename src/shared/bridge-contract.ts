export type { AgentRole, BridgeSelection, ModelTarget } from './model-contract.js';
import type { AgentRole, BridgeSelection, ModelTarget } from './model-contract.js';
import { BridgeError, type TokenUsage } from './errors.js';
import type { WebFetchTask, WebFetchResult, WebLink, WebResult } from './web-contract.js';

export interface ModelRequest {
  role: Exclude<AgentRole,'draw'>;
  taskSteps?:import('./tool-contract.js').TaskStep[];
  webSearch?: true;
  tools?:import('./tool-contract.js').ToolSpec[];
  onProgress?: () => void;
  cacheSessionId?:string;
  // Host-generated boundaries within the serialized, time-scoped messages.
  historyLayout?: { past: number; linked: number };
  // Host diagnostic only. Never serialized into the prompt.
  phase?: 'gate'|'initial'|'followUp'|'scheduled'|'schedule'|'feedback';
  audioPcm?:Buffer;
  imagePlugin?:string;
  previewEdge?:number;
  region?:import('./vision-input.js').ImageRegion;
  audioPlugin?:string;
  imageSha256?: string | string[];
  // Transient generated image, never serialized into a bridge frame.
  drawing?:Buffer;
  system: string;
  content: string;
  signal: AbortSignal;
  timeoutMs: number;
  connectionTimeoutMs?:number;
}
export interface ModelResult {
  text: string;
  toolCall?: import('./tool-contract.js').ToolCall;
  callId?:string;
  declaredTools?: string[];
  // Local comparison only. The provider's reported cache reads remain authoritative.
  historyPrefix?: {
    blocks:number; matched?:number; settingsChanged?:boolean;
    sessionTag?:string; phase?:ModelRequest['phase']; layoutChanged?:boolean;
    added?:string[]; removed?:string[]; firstDifference?:'instructions'|'headTools'|'history'|'tailTools'|'turn'|'same';
    toolPlacement?:'head'|'tail'; toolsChanged?:boolean; instructionsChanged?:boolean; tailTools?:boolean;
  };
  sources?: WebLink[];
  samples?: number;
  usage?: TokenUsage;
}
export interface ModelProvider {
  readonly drawingInput?: boolean;
  readonly ready?: boolean;
  webFetch?(task: WebFetchTask, signal: AbortSignal): Promise<WebFetchResult>;
  search?(query: string, signal: AbortSignal): Promise<WebResult[]>;
  complete(request: ModelRequest, target: ModelTarget): Promise<ModelResult>;
  generate?(model:string,prompt:string,original:Buffer|undefined,signal:AbortSignal,sessionId?:string):Promise<{image:Buffer;usage?:TokenUsage}>;
  listModels?(provider:ModelTarget['provider'],signal:AbortSignal):Promise<string[]>;
}

// A plugin owns its private wire format and credentials. Only these
// model operations and sanitized selection metadata are visible to Core.
export interface ModelBridge extends ModelProvider {
  readonly ready:boolean;
  selection(timeoutMs?:number):Promise<BridgeSelection>;
  onHealth?: (ready:boolean,selection?:BridgeSelection)=>void;
  close():Promise<void>;
}

export interface BridgeContext {
  readonly environment:NodeJS.ProcessEnv;
  readonly imageCache?:string;
  readonly options:Readonly<Record<string,string>>;
}
export interface BridgePlugin {
  readonly id:string;
  readonly label:string;
  readonly environment?:readonly string[];
  // Public options only. Secrets stay with the adapter's credential store.
  readonly fields?:readonly {key:string;label:string;placeholder?:string}[];
  create(context:BridgeContext):ModelBridge;
}
export interface BridgeRoute {
  id:string;
  selection:BridgeSelection;
  connection?:ModelBridge;
  recovering?:boolean;
}
export type BridgeRoutes=Readonly<Record<AgentRole,BridgeRoute>>;

// A non-empty, truncated result still reached the provider with a known
// layout. Keep its local prefix comparison on the failure path too.
export class TruncatedCompletion extends BridgeError {
  constructor(usage:TokenUsage|undefined,readonly historyPrefix:ModelResult['historyPrefix']) {
    super('INCOMPLETE','Model response was truncated.',usage);
  }
}
