import type { Model,UserMessage } from '@earendil-works/pi-ai';
import type { DrawParams,TokenUsage,WebLink,WebResult } from '../../../../bridge/protocol.js';
import type { loadPiSettings } from './pi-settings.js';
import type { SearchProfile } from '../../../../shared/search-plugin.js';

export type Runtime=Awaited<ReturnType<typeof loadPiSettings>>;
interface Adapter {
  requiresOAuth?:boolean;
  supports(model:Model<string>):boolean;
}

// Bytes have already passed the host's hash, age, type and batch limits.
// No plugin can provide its own file name or choose the recipient.
export interface VisionAdapter {
  id:string;
  default?:boolean;
  supports(model:Model<string>,native:boolean):boolean;
  encode(input:{
    files:readonly {bytes:Buffer;mimeType:string}[];
    previewEdge?:number;
    region?:import('../../../../shared/vision-input.js').ImageRegion;
    provider:string;role?:string;text:string;signal:AbortSignal;
  }):Promise<{content:UserMessage['content'];samples:number;payload?:(body:unknown)=>unknown}>;
}

export interface DrawingAdapter extends Adapter {
  id:string;
  draw(pi:Runtime,dir:string,request:DrawParams,signal:AbortSignal):Promise<{imageSha256:string;usage?:TokenUsage}>;
}

export interface HostedSearch {
  payload(body:unknown):unknown;
  capture(event:unknown):void;
  results(usage?:TokenUsage):WebLink[];
}

export type SearchAdapter=Adapter & {profile:SearchProfile} & (
  {mode:'hosted';create:()=>HostedSearch} |
  {mode:'direct';run:(query:string,signal:AbortSignal,apiKey?:string)=>Promise<{results:WebResult[]}>}
);
