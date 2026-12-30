import { channelFor } from '../shared/channel.js';
import { sourceKey } from '../shared/storage.js';
import { ruleFor,repeatSettings,type RepeatSettings } from './repeat-settings.js';
import { fingerprint, imageType, qqImageLimit } from '../shared/media.js';
import type { Message, Reply, Segment } from './contracts.js';
import type { RepeatedImage } from './stickers.js';
import { isImage } from './image-query.js';
import { sameRepeatImage } from './repeat-image.js';

export type Original = (message: Message, signal: AbortSignal) => Promise<Buffer | undefined>;
export type CachedEcho = (group:string,digest:string) => Promise<Buffer|undefined>;
export interface Pending { message: Message; previous?: Message }
export interface Echo {caption:string; images:string[]}
interface Match {reply:Reply; previousImages:RepeatedImage[]; echo:Echo}

function caption(m: Message) {
  return m.attachments.length && (m.sticker || m.text === '〔表情包〕') ? '' : m.text;
}

// Capture adjacency at receive time, independent of batching, task priority and
// download latency. Only the most recent eligible message is held per QQ group.
export class GroupRepeater {
  private readonly last = new Map<string, {message:Message; speakers:Set<string>}>();
  private readonly repeated = new WeakSet<Message>();
  private readonly matches = new WeakMap<Message, Map<string, Message>>();
  private readonly originals = new WeakMap<Message,string>();
  private readonly cooldown = new Map<string,number>();
  // A break in adjacency does not change what the bot last echoed.
  // Store only hashes of the caption and verified image variants.
  private readonly lastSent = new Map<string,Echo>();
  private readonly rules = new Map<string,ReturnType<typeof ruleFor>>();

  constructor(private readonly original?: Original, private readonly quiet: readonly string[] = [],
      private readonly config:RepeatSettings=repeatSettings.parse({}),private readonly cached?:CachedEcho,
      private readonly restore?:(group:string)=>Echo|undefined) {}

  private rule(group:string) {
    let rule=this.rules.get(group);
    if (!rule) {
      rule=ruleFor(this.config,group);
      this.rules.set(group,rule);
    }
    return rule;
  }

  ready(group:string) {
    return (this.last.get(group)?.speakers.size ?? 0)>=this.rule(group).minMembers;
  }

  delivered(group:string,match:Match) {
    this.lastSent.set(group,match.echo);
    const seconds=this.rule(group).cooldownSeconds;
    if (seconds) this.cooldown.set(group,Date.now()+seconds*1000);
  }

  // Only the owner of the pending batch knows whether all sources still
  // exist after asynchronous image comparison.
  cover(sources:Message[]) {
    if (sources.some(m=>m.noRepeat)) return false;
    for (const source of sources) this.repeated.add(source);
    return true;
  }

  covered(message:Message) { return this.repeated.has(message); }

  interrupt(groupId: string) { this.last.delete(groupId); }

  clear(matches: (id: string) => boolean, reconnecting=false) {
    for (const id of this.rules.keys()) if (matches(id)) {
      this.interrupt(id);
      // A resumed session keeps delivery state, never adjacency across an outage.
      if (reconnecting) continue;
      this.lastSent.delete(id);
      this.cooldown.delete(id);
      this.rules.delete(id);
    }
  }

  observe(m: Message): Message | undefined {
    const { groupId, text, attachments } = m;
    if (!channelFor(groupId).repeat) return;
    const asset = attachments[0];
    const rule=this.rule(groupId);
    if (!rule.enabled || rule.ignores(m.userId) || (this.cooldown.get(groupId) ?? 0)>Date.now() ||
        m.noRepeat || m.explicit || m.mentionedBot || m.isSelf || m.clipped || m.embedded?.length ||
        m.replyToId || m.unresolvedQuote || m.quoteSourceId || attachments.length > 1 ||
        this.quiet.some(phrase => text.includes(phrase)) ||
        (asset && (!this.original || !isImage(asset) || asset.quoted || asset.path)) ||
        /^\s*[/／]/u.test(text) || /[<@＠]|\/draw\s+auth\b|〔(?:附件地址已移除|凭据已移除|已隐藏)〕/iu.test(text)) {
      this.interrupt(groupId);
      return;
    }
    const prior = this.last.get(groupId);
    const previous=prior?.message;
    if (prior && previous && previous.attachments.length === attachments.length && caption(previous) === caption(m)) {
      if (prior.speakers.size<rule.minMembers) prior.speakers.add(m.userId);
      prior.message=m;
      return previous;
    }
    this.last.set(groupId,{message:m,speakers:new Set([m.userId])});
  }

  // Only batch tasks compare images. A signed URL, display label or model
  // description is never evidence that two attachments have identical bytes.
  async match({ previous, message }: Pending, signal: AbortSignal): Promise<{sources:Message[];send?:Match} | undefined> {
    if (!previous) return;
    const continued = this.repeated.has(previous);
    const prior=this.matches.get(previous);
    this.matches.delete(previous);
    if (!continued && !prior && previous.userId === message.userId) return;
    const segments: Segment[] = [];
    const text = caption(message);
    if (text) segments.push({ type: 'text', text });
    if (message.attachments.length) {
      if (!this.original) return;
      try {
        const first = await this.original(previous, signal);
        if (!first || first.length >= qqImageLimit || !imageType(first)) return;
        const second = await this.original(message, signal);
        if (!second || second.length >= qqImageLimit || !imageType(second) ||
            !await sameRepeatImage(first, second, signal)) return;
        // Retain only the verified source hash, never the first image or a
        // permanent alias between differently compressed pictures.
        if (!continued) this.originals.set(previous,fingerprint(first));
        segments.push({ type: 'image', data: second });
      } catch {
        signal.throwIfAborted();
        return;
      }
    }
    signal.throwIfAborted();
    if (continued) return {sources:[previous,message]};
    // Caption adjacency only wakes the batch. Count distinct senders after
    // checking the original bytes for each consecutive pair in the chain.
    const members=new Map(prior ?? [[previous.userId,previous]]);
    members.delete(message.userId);
    members.set(message.userId,message);
    if (members.size<this.rule(message.groupId).minMembers) {
      this.matches.set(message,members);
      return;
    }
    const sources=[...members.values()];
    if (sources.some(m=>m.noRepeat)) return;
    if ((this.cooldown.get(message.groupId) ?? 0)>Date.now()) return {sources};
    const previousImages=sources.slice(0,-1).reverse().flatMap(m=>{
      const digest=this.originals.get(m);
      return digest ? [{id:m.id,digest}] : [];
    });
    const image=segments.find(segment=>segment.type==='image');
    const echo={caption:sourceKey(message.groupId,text),images:image ? [...new Set([fingerprint(image.data),...previousImages.map(item=>item.digest)])] : []};
    // Read the saved fingerprint only for a verified run after a fresh start.
    const sent=this.lastSent.get(message.groupId) ?? this.restore?.(message.groupId);
    if (sent?.caption===echo.caption) {
      if (!image && !sent.images.length) return {sources};
      if (echo.images.some(digest=>sent.images.includes(digest))) return {sources};
      // Two runs can have disjoint byte hashes after QQ recompression.
      // Reuse the cached original only, never fetch a past message again.
      if (image && sent.images[0] && this.cached) {
        const bytes=await this.cached(message.groupId,sent.images[0]).catch(()=>undefined);
        signal.throwIfAborted();
        if (bytes && await sameRepeatImage(bytes,image.data,signal)) return {sources};
      }
    }
    return {sources,send:{reply:{ groupId: message.groupId, replyToId: message.id, sourceIds:sources.map(m=>m.id),
      repeat: true, segments },previousImages,echo}};
  }
}
