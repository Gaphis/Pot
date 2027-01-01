import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { channelFor } from '../shared/channel.js';
import { recognitionScope } from './recognition.js';
import { idFor,memberKey } from './member-id.js';
import type { Message } from './contracts.js';

export interface RequestOrigin {
  scope:string;
  window:'group'|'private'|'unknown';
  trigger:'direct'|'batch'|'command'|'memory'|'scheduled'|'system';
  users:string[];
}

// Raw identifiers are available only to the local ledger writer. They must
// never be serialized into model requests, CLI events or admin snapshots.
const identities=new WeakMap<RequestOrigin,{groupId:string;users:string[]}>();
export function requestIdentity(origin:RequestOrigin|undefined) {
  return origin && identities.get(origin);
}

export function originFor(group:string,trigger:RequestOrigin['trigger'],users:string[]=[]):RequestOrigin {
  const origin={scope:recognitionScope(group),window:channelFor(group).scopeKind,trigger,users};
  identities.set(origin,{groupId:group,users:[]});
  return origin;
}

export function messageOrigin(messages:readonly (Pick<Message,'groupId'|'userId'> & {isSelf?:boolean})[],
    trigger:RequestOrigin['trigger']) {
  const group=messages[0]?.groupId;
  if (!group) return;
  const users=new Set<string>();
  for (const m of messages) if (m.groupId===group && !m.isSelf) users.add(m.userId);
  const origin=originFor(group,trigger,[...users].map(id=>idFor(memberKey(group,id))));
  identities.set(origin,{groupId:group,users:[...users]});
  return origin;
}

// Host-only correlation. Never use the trace as a conversation or model cache key.
const turns = new AsyncLocalStorage<{id?:string;origin?:RequestOrigin}>();

export function newTurnId(): string { return randomUUID(); }
export function currentTurnId() { return turns.getStore()?.id; }
export function currentOrigin() { return turns.getStore()?.origin; }
export function inTurn<T>(id: string, run: () => T,origin?:RequestOrigin): T {
  return turns.run({id,origin:origin ?? (id===currentTurnId()?currentOrigin():undefined)}, run);
}
export function withOrigin<T>(origin:RequestOrigin|undefined,run:()=>T):T {
  return turns.run({id:currentTurnId(),origin},run);
}
