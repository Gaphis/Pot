import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { QQSender } from '../plugin/qq/gateway.js';
import { recognitionScope } from '../harness/recognition.js';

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
export const memberKey = (groupId:string,userId:string) => createHash('sha256').update(JSON.stringify([groupId,userId])).digest('hex');
export const idFor = (key: string) => '#' + Buffer.from(key,'hex').toString('base64url').slice(0,12);

// Store only scoped digests and the fields supplied by QQ. Do not derive identities from
// quoted messages, free text, an @ target, an image or a matching nickname in another group.
export class MemberDirectory {
  private readonly members = new Map<string,Member>();
  private readonly file: string;
  private readOnly = false;
  private warning = '';

  constructor(file:string) {
    this.file = file;
    if (!existsSync(file)) return;
    try {
      const state = saved.parse(JSON.parse(readFileSync(file,'utf8')));
      for (const entry of state.members) this.members.set(entry.key,entry);
    } catch {
      this.readOnly = true;
      this.warning = '成员缓存无法读取，已保留原文件，本次只在内存记录。';
    }
  }

  private save() {
    if (this.readOnly) return;
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify({version:1,members:[...this.members.values()]})+'\n',{flag:'wx',mode:0o600});
      renameSync(tmp,this.file);
      this.warning = '';
    } catch {
      this.warning = '成员缓存写入失败，本次资料保留在内存。';
      try { rmSync(tmp,{force:true}); } catch { /* Never block message delivery. */ }
    }
  }

  observe(groupId:string, userId:string, timestamp:number, sender?:QQSender) {
    const key = memberKey(groupId,userId);
    const current: Member = this.members.get(key) ?? {
      key, scope:recognitionScope(groupId), count:0, imported:0, lastSeen:0, aliases:[],
    };
    current.count++;
    if (sender && timestamp >= current.lastSeen) {
      const earlier = [current.card,current.username];
      if (sender.card) current.card = sender.card;
      if (sender.username) current.username = sender.username;
      if (sender.role) current.role = sender.role;
      if (sender.avatar !== undefined) current.avatar = sender.avatar;
      current.aliases = [...new Set([...earlier,...current.aliases])].filter((value):value is string =>
        !!value && value !== current.card && value !== current.username).slice(0,5);
    }
    current.lastSeen = Math.max(current.lastSeen,timestamp);
    this.members.set(key,current);
    this.save();
    return { id:idFor(key), name:current.card ?? current.username, role:current.role };
  }

  snapshot(groups:string[]) {
    const scopes = new Set(groups.map(recognitionScope));
    const rows = [...this.members.values()].filter(m=>scopes.has(m.scope))
      .sort((a,b)=>b.lastSeen-a.lastSeen)
      .map(({key,...fields})=>({id:idFor(key),...fields}));
    return { rows, warning:this.warning };
  }
}
