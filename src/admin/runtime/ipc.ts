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
export const bridgeMutationTimeoutMs=310_000;

export type Health = {modelReady:boolean; profile:string; provider:string; model:string};
export type PollCursor = { version:number; usage:number };
export type StateView='full'|'compact'|'plugins'|'interest';
export type Query =
  | {kind:'state'; view:StateView; version?:string; cursor?:PollCursor}
  | {kind:'sticker'; scope:string; digest:string}
  | {kind:'image'; digest:string}
  | {kind:'usage-requests'; before?:number}
  | {kind:'post'; action:string; body:unknown; view:StateView; deadline?:number};

export type Result =
  | {kind:'state'; data:Record<string,unknown>}
  | {kind:'data'; data:unknown}
  | {kind:'markdown'; text:string}
  | {kind:'image'; mime:string; bytes:Buffer}
  | {kind:'unchanged'}
  | {kind:'error'; status:number; error:string};

// Lives only on the private IPC pipe and in the current supervisor. Never
// include this value in Query, Result, Health, a launch argument or an event.
export type OneBotHandoff = { token:string; binding:string; user?:string; sending:boolean; grant:number };

// Core -> worker commands and worker -> core snapshots travel independently.
// A queued snapshot cannot roll back a revocation if that worker then exits.
export class OneBotRecovery {
  #session?:OneBotHandoff;
  #disconnect=0;
  #mute=0;

  get session() { return this.#session; }
  update(session?:OneBotHandoff) {
    if (!session) {this.#session=undefined;return;}
    if (session.grant<=this.#disconnect) return;
    this.#session={...session,sending:session.sending && session.grant>this.#mute};
  }
  requested(id:number,query:Query) {
    if (query.kind!=='post') return;
    if (query.action==='disconnect') {
      this.#disconnect=id;
      this.#session=undefined;
    } else if (query.action==='send-mode' && (query.body as {enabled?:unknown}|null)?.enabled===false) {
      this.#mute=id;
      if (this.#session) this.#session.sending=false;
    }
  }
}
// Runtime actions still use the controller allowlist. The browser never sets
// process arguments or constructs a worker initialization message.
export type ControlMessage =
  | {type:'restore'; onebot?:OneBotHandoff}
  | {type:'request'; id:number; query:Query}
  | {type:'upgrade'; headers:IncomingHttpHeaders; head:Buffer}
  | {type:'stop'; drain:boolean};

export type RuntimeMessage =
  | {type:'connecting';timeoutMs:number}
  | {type:'boot'}
  | {type:'onebot'; session?:OneBotHandoff}
  | {type:'ready'|'health'; health:Health}
  | {type:'response'; id:number; result:Result}
  | {type:'restart'}
  | {type:'saving'; expired:boolean}
  | {type:'failed'; stage:'start'|'shutdown'};

export class Unavailable extends Error {}
