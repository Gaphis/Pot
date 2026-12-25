import type { IncomingHttpHeaders } from 'node:http';

export type Health = {modelReady:boolean; profile:string; provider:string; model:string};
export type Query =
  | {kind:'state'; full:boolean; version?:string}
  | {kind:'image'; digest:string}
  | {kind:'post'; action:string; body:unknown; full:boolean};

export type Result =
  | {kind:'state'; data:Record<string,unknown>}
  | {kind:'data'; data:unknown}
  | {kind:'image'; mime:string; bytes:Buffer}
  | {kind:'unchanged'}
  | {kind:'error'; status:number; error:string};

// The browser cannot supply process arguments, executable paths or arbitrary
// RPC methods. Runtime actions still use Controller's allowlist.
export type ControlMessage =
  | {type:'request'; id:number; query:Query}
  | {type:'upgrade'; headers:IncomingHttpHeaders; head:Buffer}
  | {type:'stop'; drain:boolean};

export type RuntimeMessage =
  | {type:'ready'|'health'; health:Health}
  | {type:'response'; id:number; result:Result}
  | {type:'restart'}
  | {type:'saving'; expired:boolean}
  | {type:'failed'; stage:'start'|'shutdown'};

export class Unavailable extends Error {}
