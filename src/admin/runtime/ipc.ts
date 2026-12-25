import type { IncomingHttpHeaders } from 'node:http';

// The worker owns the first deadline. The supervisor grants two seconds
// more for the process to close pipes and finish releasing native handles.
export const shutdownBudget = {
  drain: 20_000,
  saveAfterDrain: 10_000,
  immediate: 9_000,
  margin: 2_000,
} as const;

export function workerLimit(drain: boolean) {
  return drain ? shutdownBudget.drain + shutdownBudget.saveAfterDrain : shutdownBudget.immediate;
}

// The browser gives an import 70 s: up to 30 s to receive the body, 30 s
// for the worker, plus response margin. Only Web Control can set a deadline.
export const importTransferMs=30_000;
export const mutationTimeoutMs=30_000;

export type Health = {modelReady:boolean; profile:string; provider:string; model:string};
export type PollCursor = { version:number; usage:number };
export type Query =
  | {kind:'state'; full:boolean; version?:string; cursor?:PollCursor}
  | {kind:'sticker'; scope:string; digest:string}
  | {kind:'image'; digest:string}
  | {kind:'post'; action:string; body:unknown; full:boolean; deadline?:number};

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
