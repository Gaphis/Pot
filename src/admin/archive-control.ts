import { z } from 'zod';
import type { Config } from '../harness/contracts.js';
import { hash } from '../shared/storage.js';
import { InputError } from '../shared/errors.js';
import { archiveActions, archiveConfirmation } from './archive-settings.js';
import type { ChatSession } from './session/session.js';
import type { AdminEvents } from './events.js';

// Retained rooms may only be cleared through the confirmed sequence returned
// by this control instance. Reading still requires an active, authorized room.
export class ArchiveControl {
  readonly actions;

  constructor(config:Config,file:string|undefined,private readonly chat:ChatSession,
      events:AdminEvents,closing:()=>boolean) {
    const archive=archiveActions(config,file,chat.archive,key=>this.archiveGroup(key));
    this.actions={
      'archive-clear-retained': async (body:unknown)=>{
        const {group,through}=archiveConfirmation.parse(body);
        const allowed=()=>!closing() && this.retainedBounds.get(group)===through &&
          !this.chat.archiveKeys().some(row=>row.key===group);
        if (!allowed()) throw new InputError('存档或读取权限已变化，请重新列出存档。');
        await this.chat.archive.clearRetained(group,through,allowed);
        this.retainedBounds.delete(group);
        events.record('log','system','已清空所选未开放群存档。');
      },
      'archive-clear': async (body:unknown)=>{
        await archive['archive-clear'](body);
        events.record('log','system','已清空所选群的本机消息存档。');
      },
      'archive-retention': (body:unknown)=>{
        archive['archive-retention'](body);
        events.record('log','system','已更新群消息保留天数。');
      },
    };
  }

  private readonly retainedBounds = new Map<string,number>();

  async retainedArchives(input:unknown) {
    z.strictObject({}).parse(input);
    const stored=await this.chat.archive.retained();
    const active=new Set(this.chat.archiveKeys().map(row=>row.key));
    const entries=stored.filter(row=>!active.has(row.group));
    this.retainedBounds.clear();
    for (const row of entries) this.retainedBounds.set(row.group,row.through);
    return {entries};
  }

  private archiveGroup(key:string) {
    const id=this.chat.archiveGroups().find(g=>hash(g)===key);
    if (!id) throw new InputError('该群当前未授权读取。');
    return id;
  }

  groupMessages(input: unknown) {
    const {group, ...query} = z.strictObject({
      group: z.string().regex(/^[a-f0-9]{64}$/),
      before: z.int().positive().optional(),
      limit: z.int().min(1).max(100).optional(),
      query: z.string().trim().max(128).optional(),
    }).parse(input);
    return this.chat.archive.page(this.archiveGroup(group), query);
  }
}
