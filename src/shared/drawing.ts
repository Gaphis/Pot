export interface DrawingRequest {
  groupId:string;
  userId:string;
  messageId:string;
  prompt:string;
  model?:string;
  size?:{width:number;height:number};
  referenceImage?:Buffer;
  referenceMode?:'char'|'style';
}
export interface DrawingProvider {
  available?():boolean;
  readonly supportsReference?:boolean;
  prepare?(value:string, signal:AbortSignal,withReference?:boolean):Promise<{
    size:{width:number;height:number};prompt:string;referenceMode?:DrawingRequest['referenceMode'];
  }|{error:string}>;
  generate(request:DrawingRequest,signal:AbortSignal):Promise<Buffer>;
}
export type MemoryReport={
  mode:'vram'|'all';status:'done'|'busy'|'failed';time:number;
  vramBefore?:number;vramFree?:number;ramFree?:number;rssReleased?:number;
};
export interface DrawingMemory {
  snapshot():MemoryReport|undefined;
  release(mode:MemoryReport['mode']):Promise<void>;
}
