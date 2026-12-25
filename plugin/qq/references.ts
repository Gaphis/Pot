import { createHash } from 'node:crypto';
import type { Message } from '../../shared/channel.js';

// Index only the two routing fields, never the rest of message_scene.ext.
import type { MessageReferences as QQReferences } from '../../shared/channel.js';
export type { MessageReferences as QQReferences } from '../../shared/channel.js';
export function references(ext: string[], quote?: string): QQReferences | undefined {
  const read = (pattern: RegExp) => ext.find(s=>pattern.test(s))?.replace(pattern,'').trim();
  const hash = (value?: string) => value && value.length <= 512
    ? createHash('sha256').update(value).digest('hex') : undefined;
  const current = hash(read(/^(?:msg_idx=|msgIdx:)/));
  const parent = hash(quote?.trim() || read(/^(?:ref_msg_idx=|refMsgIdx:)/));
  return current || parent ? {current,parent} : undefined;
}

export class QuoteIndex {
  private readonly groups = new Map<string,Map<string,{id:string; sourceId?:string; imageDigest?:string} | null>>();

  remember(groupId:string, reference:string, id:string, sourceId?:string,imageDigest?:string) {
    let index = this.groups.get(groupId);
    if (!index) this.groups.set(groupId,index=new Map());
    const previous = index.get(reference);
    // A conflicting index stays unusable until it ages out of the window.
    const conflict = previous !== undefined && (previous?.id !== id || previous?.sourceId !== sourceId);
    index.set(reference,conflict ? null : {id,sourceId,imageDigest});
    if (index.size>256) index.delete(index.keys().next().value!);
  }

  route(message:Message, refs?:QQReferences) {
    if (!refs) return;
    let imageDigest:string|undefined;
    if (refs.parent) {
      const original = this.groups.get(message.groupId)?.get(refs.parent);
      if (original && original.id !== message.id) {
        message.replyToId = original.id;
        imageDigest=original.imageDigest;
        if (original.sourceId) message.quoteSourceId = original.sourceId;
      } else message.unresolvedQuote = true;
    }
    if (refs.current) this.remember(message.groupId,refs.current,message.id);
    return imageDigest;
  }
  forget(groupId?:string) {
    if(groupId) this.groups.delete(groupId);
    else this.groups.clear();
  }
}
