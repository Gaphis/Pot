import { imageType } from '../bridge/image-file.js';
import type { Message, Reply, Segment } from './contracts.js';
import { isImage } from './image-query.js';
import { sameRepeatImage } from './repeat-image.js';

export type Original = (message: Message, signal: AbortSignal) => Promise<Buffer | undefined>;
export interface Pending { message: Message; previous?: Message }

function caption(m: Message) {
  return m.attachments.length && m.text === '〔表情包〕' ? '' : m.text;
}

// Capture adjacency at receive time, independent of batching, task priority and
// download latency. Only the most recent eligible message is held per QQ group.
export class GroupRepeater {
  private readonly last = new Map<string, Message>();
  private readonly repeated = new WeakSet<Message>();

  constructor(private readonly original?: Original, private readonly quiet: readonly string[] = []) {}

  interrupt(groupId: string) { this.last.delete(groupId); }

  clear(matches: (id: string) => boolean) {
    for (const id of this.last.keys()) if (matches(id)) this.interrupt(id);
  }

  observe(m: Message): Message | undefined {
    const { groupId, text, attachments } = m;
    if (!/^qq:[^:]+:group:[^:]+$/.test(groupId)) return;
    const asset = attachments[0];
    if (m.noRepeat || m.explicit || m.mentionedBot || m.isSelf || m.clipped || m.embedded?.length ||
        m.replyToId || m.unresolvedQuote || m.quoteSourceId || attachments.length > 1 ||
        this.quiet.some(phrase => text.includes(phrase)) ||
        (asset && (!this.original || !isImage(asset) || asset.quoted || asset.path)) ||
        /^\s*[/／]/u.test(text) || /[<@＠]|\/draw\s+auth\b|〔(?:附件地址已移除|凭据已移除|已隐藏)〕/iu.test(text)) {
      this.interrupt(groupId);
      return;
    }
    const previous = this.last.get(groupId);
    this.last.set(groupId, m);
    if (previous && previous.attachments.length === attachments.length && caption(previous) === caption(m)) {
      return previous;
    }
  }

  // Only batch tasks compare images. A signed URL, display label or model
  // description is never evidence that two attachments have identical bytes.
  async match({ previous, message }: Pending, signal: AbortSignal): Promise<Reply | 'continued' | undefined> {
    if (!previous) return;
    const continued = this.repeated.has(previous);
    if (!continued && previous.userId === message.userId) return;
    const segments: Segment[] = [];
    const text = caption(message);
    if (text) segments.push({ type: 'text', text });
    if (message.attachments.length) {
      if (!this.original) return;
      try {
        const first = await this.original(previous, signal);
        if (!first || first.length >= 5 * 1024 * 1024 || !imageType(first)) return;
        const second = await this.original(message, signal);
        if (!second || second.length >= 5 * 1024 * 1024 || !imageType(second) ||
            !await sameRepeatImage(first, second, signal)) return;
        segments.push({ type: 'image', data: second });
      } catch {
        signal.throwIfAborted();
        return;
      }
    }
    this.repeated.add(message);
    if (continued) return 'continued';
    return { groupId: message.groupId, replyToId: message.id, sourceIds: [previous.id, message.id],
      repeat: true, segments };
  }
}
