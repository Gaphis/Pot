import type { Message } from '../harness/contracts.js';
import type { SenderInfo } from '../shared/channel.js';
import { isGroup } from '../shared/channel.js';
import { memberKey } from '../harness/member-id.js';
import { sourceKey } from '../shared/storage.js';

export type ResolveMember = (group:string,name:string)=>string|undefined;
type Selection = {key:string;mentioned:boolean} | {status:'ambiguous'|'unknown'};

// Keep only scoped digests for the lifetime of pending turns. Only QQ's
// outer mention metadata can authorize the special "mentioned" selector.
export class ProfileTargets {
  private readonly mentions=new Map<string,string|null>();

  observe(m:Message,sender?:SenderInfo) {
    if (!isGroup(m.groupId) || (!sender?.targets?.length && !sender?.ambiguousTarget)) return;
    const ids=sender.targets;
    const key=ids?.length===1 && !sender.ambiguousTarget ? memberKey(m.groupId,ids[0]!) : null;
    this.mentions.set(sourceKey(m.groupId,m.id),key);
    if (this.mentions.size>4096) this.mentions.delete(this.mentions.keys().next().value!);
  }

  withdraw(group:string,id:string) {this.mentions.delete(sourceKey(group,id));}
  clear() {this.mentions.clear();}

  private candidates(messages:readonly Message[]) {
    const last=messages.at(-1)!;
    const own=messages.filter(m=>m.userId===last.userId && m.groupId===last.groupId && !m.isSelf);
    const keys=new Set(own.map(m=>this.mentions.get(sourceKey(m.groupId,m.id))).filter(k=>k!==undefined));
    return {own,keys};
  }

  hasMention(messages:readonly Message[]) {
    return this.candidates(messages).keys.size>0;
  }

  select(messages:readonly Message[],target:string,resolve?:ResolveMember):Selection {
    const {groupId,userId}=messages.at(-1)!;
    const {own,keys}=this.candidates(messages);
    if (!isGroup(groupId) || !own.length || own.some(m=>m.clipped)) return {status:'unknown'};
    const mentioned=!!keys.size || own.some(m=>m.mentionedBot);
    if (target==='me') return {key:memberKey(groupId,userId),mentioned};
    if (keys.has(null) || keys.size>1) return {status:'ambiguous'};
    const at=keys.values().next().value;
    if (target==='mentioned') return at ? {key:at,mentioned} : {status:'unknown'};
    // Names must occur in the request itself. Do not use an old nickname
    // from another room or allow the model to search by a private account ID.
    const name=target.replace(/^[@＠]/,'').trim();
    if (!name || !own.some(m=>m.text.includes(name))) return {status:'unknown'};
    const key=resolve?.(groupId,name);
    if (key==='ambiguous' || (at && key && key!==at)) return {status:'ambiguous'};
    return key ? {key,mentioned} : {status:'unknown'};
  }
}
