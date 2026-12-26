import { containsCredentials } from '../shared/sensitive-text.js';
import { ruleFor,type RepeatSettings } from '../harness/repeat-settings.js';
import { idFor,memberKey } from '../harness/member-id.js';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { QQSender } from '../plugin/qq/gateway.js';
import { recognitionScope } from '../harness/recognition.js';
import { JsonWriter } from '../harness/json-writer.js';

const name = z.string().trim().min(1).max(96);
const member = z.object({
  scope: z.string().regex(/^[a-f0-9]{12}$/), key:z.string().regex(/^[a-f0-9]{64}$/),
  count:z.int().nonnegative(), lastSeen:z.int().nonnegative(),
  imported:z.int().nonnegative().default(0),
  username:name.optional(), card:name.optional(),
  role:z.enum(['owner','admin','member']).optional(), avatar:z.boolean().optional(),
  aliases:z.array(name).max(5).default([]),
});
const saved = z.object({version:z.literal(1),members:z.array(member)});
type Member = z.infer<typeof member>;
export { idFor,memberKey };

// Store only scoped digests and the fields supplied by QQ. Do not derive identities from
// quoted messages, free text, an @ target, an image or a matching nickname in another group.
export class MemberDirectory {
  private readonly members = new Map<string,Member>();
  private readonly writer?: JsonWriter;
  private warning = '';

  constructor(file:string, private readonly capacity=10000, changed=()=>{}, private readonly repeat?:RepeatSettings) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid member capacity.');
    if (existsSync(file)) {
      try {
        const state = saved.parse(JSON.parse(readFileSync(file,'utf8')));
        for (const entry of state.members) this.members.set(entry.key,entry);
        this.trim();
      } catch {
        this.warning = '成员缓存无法读取，已保留原文件，本次只在内存记录。';
        return;
      }
    }
    this.writer = new JsonWriter(file, () => ({version:1,members:[...this.members.values()]}), failed => {
      this.warning = failed ? '成员缓存写入失败，正在重试。' : '';
      changed();
    });
  }

  flush() { return this.writer?.flush(); }

  resolve(groupId:string,id:string) {
    const scope=recognitionScope(groupId);
    const matches=[...this.members.values()].filter(m=>m.scope===scope && idFor(m.key)===id);
    return matches.length===1 ? matches[0]!.key : undefined;
  }

  resolveProfile(groupId:string,target:string) {
    if (/^#[\w-]{12}$/.test(target)) return this.resolve(groupId,target);
    const scope=recognitionScope(groupId);
    let found:string|undefined;
    for (const row of this.members.values()) {
      if (row.scope!==scope || (row.card!==target && row.username!==target)) continue;
      if (found) return 'ambiguous';
      found=row.key;
    }
    return found;
  }

  private lastView?: { groups: string; rows: ReturnType<MemberDirectory['visible']> };

  private trim() {
    if (this.members.size <= this.capacity) return;
    // Leave headroom so a burst of new speakers doesn't sort the table on every event.
    const keep = this.capacity - Math.floor(this.capacity / 10);
    const oldest = [...this.members.values()].sort((a,b)=>a.lastSeen-b.lastSeen);
    for (const entry of oldest.slice(0,oldest.length-keep)) this.members.delete(entry.key);
  }

  observe(groupId:string, userId:string, timestamp:number, sender?:QQSender) {
    const key = memberKey(groupId,userId);
    const current: Member = this.members.get(key) ?? {
      key, scope:recognitionScope(groupId), count:0, imported:0, lastSeen:0, aliases:[],
    };
    current.count++;
    if (sender && timestamp >= current.lastSeen) {
      const earlier = [current.card,current.username];
      if (sender.card) current.card = containsCredentials(sender.card) ? undefined : sender.card;
      if (sender.username) current.username = containsCredentials(sender.username) ? undefined : sender.username;
      if (sender.role) current.role = sender.role;
      if (sender.avatar !== undefined) current.avatar = sender.avatar;
      current.aliases = [...new Set([...earlier,...current.aliases])].filter((value):value is string =>
        !!value && value !== current.card && value !== current.username).slice(0,5);
    }
    current.lastSeen = Math.max(current.lastSeen,timestamp);
    this.members.set(key,current);
    this.lastView=undefined;
    this.trim();
    this.writer?.changed();
    return { id:idFor(key), name:current.card ?? current.username, role:current.role };
  }

  private visible(groups:string[]) {
    const scopes = new Map(groups.map(group=>[recognitionScope(group),this.repeat && ruleFor(this.repeat,group)]));
    return [...this.members.values()].filter(m=>scopes.has(m.scope))
      .sort((a,b)=>b.lastSeen-a.lastSeen)
      .map(({key,...fields})=>{
        const id=idFor(key);
        return {id,...fields,...(scopes.get(fields.scope)?.excludesId(id) && {repeatExcluded:true})};
      });
  }

  snapshot(groups:string[]) {
    const key=JSON.stringify(groups);
    if(this.lastView?.groups!==key)this.lastView={groups:key,rows:this.visible(groups)};
    return { rows:this.lastView.rows, warning:this.warning };
  }
}
