import { randomBytes } from 'node:crypto';
import { IdleCache } from '../shared/idle-cache.js';
import { sourceKey } from '../shared/storage.js';
import type { Message } from './contracts.js';
import type { HistoryHit } from './history-search.js';

// Keep locators outside model-visible hits. The ranker returns references
// into its candidate list. A fabricated result cannot acquire a locator.
export type Location={id:string;seq:number;start:number};
export const locations=new WeakMap<HistoryHit,Location>();
interface View {
  group:string;
  owner:string;
  request:string;
  rows:Map<number,Location>;
}

export class TopicSources {
  private readonly views=new IdleCache<string,View>(30*60000);

  constructor(private readonly read:(group:string,request:string,row:Location)=>string|undefined) {}

  issue(message:Message,hits:HistoryHit[],indexes:Set<number>) {
    const rows=new Map<number,Location>();
    for (const index of indexes) {
      const row=locations.get(hits[index-1]!);
      if (!row) return;
      rows.set(index,row);
    }
    let code:string;
    do { code='T'+randomBytes(4).toString('hex'); } while (this.views.peek(code));
    this.views.set(code,{group:message.groupId,owner:sourceKey(message.groupId,message.userId),
      request:sourceKey(message.groupId,message.id),rows});
    return code;
  }

  lookup(message:Message,source:string) {
    const [key,n]=source.split('-');
    const view=this.views.peek(key!);
    if (!view || view.group!==message.groupId || view.owner!==sourceKey(view.group,message.userId)) return;
    const row=view.rows.get(Number(n));
    if (!row) return;
    return this.read(view.group,view.request,row);
  }

  clear(group?:string) {
    if (!group) this.views.clear();
    else for (const [id,view] of this.views.values()) if (view.group===group) this.views.delete(id);
  }
}
