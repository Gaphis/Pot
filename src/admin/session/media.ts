import { maxImageBatch } from '../../shared/model-contract.js';
import type { Recognition } from '../../harness/recognition.js';
import type { DrawAccess } from '../../harness/commands.js';
import type { Message, Reply, Delivery } from '../../harness/contracts.js';
import type { Harness } from '../../harness/harness.js';
import { isImage, type Detail, type Finding, type ImagePlan } from '../../harness/image-query.js';
import type { SenderInfo, ImageSource } from '../../shared/channel.js';
import { QuoteIndex } from '../../plugin/qq/references.js';
import { safeText } from '../../plugin/qq/transcript.js';
import type { DrawTokens } from '../draw-tokens.js';
import { gateLabel, type AdminEvents } from '../events.js';
import type { ImageCache, ImageView } from '../images.js';

// Source URLs and reply indices stay in the adapter. The harness receives
// only a cancellable loader for the verified original.
export class SessionMedia {
  readonly quotes = new QuoteIndex();
  private readonly pendingImages = new WeakMap<Message, ImageSource[]>();

  constructor(
    readonly images: ImageCache | undefined,
    private readonly drawTokens: DrawTokens,
    private readonly events: AdminEvents,
    private readonly current: () => Harness | undefined,
    private readonly allowedReply: (group: string) => boolean,
    private readonly collect:(host:Harness,message:Message,bytes:Buffer,result:Recognition)=>void,
  ) {}

  prepare(host: Harness, sources: ImageSource[] | undefined, observing: boolean, views: ImageView[]) {
    const cache = this.images;
    if (!cache || !sources?.length) return;
    return (m: Message, signal: AbortSignal) =>
      cache
        .enrich(m, sources, signal, observing ? gateLabel(m.groupId) : undefined, (view) => {
          if (host !== this.current() || signal.aborted) return;
          this.events.addImage(views,view);
        },(bytes,result)=>{
          if (!observing && !signal.aborted && host===this.current()) this.collect(host,m,bytes,result);
        })
        .finally(() => this.pendingImages.delete(m));
  }

  track(message: Message, sources: ImageSource[]) {
    this.pendingImages.set(message, sources);
  }

  async repeat(message: Message, signal: AbortSignal) {
    const bytes = await this.images?.original(
      message,
      message.attachments[0]!.id,
      this.pendingImages.get(message),
      signal,
    );
    if (bytes) {
      this.pendingImages.delete(message);
      const host=this.current();
      // Comparing originals must never promote an unclassified image.
      const result=this.images?.cachedSticker(message.groupId,bytes);
      if (host && result && !signal.aborted) this.collect(host,message,bytes,result);
    }
    return bytes;
  }

  async remember(reply: Reply, receipt: Delivery, allowed: () => boolean) {
    if (!receipt.reference) return;
    const image = reply.segments.find((seg) => seg.type === 'image');
    const digest =
      image && this.images ? await this.images.rememberDrawing(image.data).catch(() => undefined) : undefined;
    if (allowed())
      this.quotes.remember(reply.groupId, receipt.reference, receipt.id, reply.replyToId, digest);
  }

  async inspect(current: Message, plan: ImagePlan, signal: AbortSignal): Promise<Detail | undefined> {
    const title = '原图补查 · ' + gateLabel(current.groupId) + ' · ';
    if (plan.action === 'skip') {
      this.events.record('live', 'note', title + '门控未请求补查');
      return;
    }
    let via = '未调用模型';
    let result: Detail;
    if (plan.action === 'inspect') {
      const source = { quote: '引用', current: '当前', recent: '近期' }[plan.from];
      const indices = plan.selected.map((s) => s.index).join('、');
      result = await this.images!.detail(current, plan, signal, (method, count) => {
        via =
          source + '图 ' + indices + ' · ' + (method === 'cache' ? '复用结果' : '模型核对 ' + count + ' 张');
      });
    } else {
      const reasons = {
        clarify: { status: 'ambiguous', basis: '门控无法确定目标，请指明图片。' },
        missing: { status: 'missing', basis: '没有可用的同会话原图，请重新引用或发图。' },
        limit: { status: 'unavailable', basis: '一次最多补查 ' + maxImageBatch + ' 张原图，请指定范围。' },
        invalid: { status: 'unavailable', basis: '门控返回的图片选择无效，未提交原图。' },
      } as const;
      result = reasons[plan.action];
    }
    signal.throwIfAborted();
    const label = {
      album: '组图',
      ambiguous: '需要澄清',
      missing: '未定位原图',
      unknown: '依据不足',
      unavailable: '不可用',
      observed: '可见证据',
      candidate: '候选',
    }[result.status];
    const clean = <T extends Finding>(item: T) => ({
      ...item,
      label: item.label && safeText(item.label),
      basis: safeText(item.basis),
    });
    const view = result.status === 'album' ? { ...result, items: result.items.map(clean) } : clean(result);
    this.events.record('live', 'note', title + via + ' · ' + label, '', undefined, undefined, {
      check: view,
    });
    return result;
  }
  drawAccess(
    official: boolean,
    host: Harness,
    message: Message,
    sources?: ImageSource[],
    sender?: SenderInfo,
    digest?: string,
    named = false,
  ): DrawAccess {
    const access: DrawAccess = {
      ...this.drawTokens.forUser(message, this.events.changed),
      reference: sender?.replyIndex,
    };
    if (!official) {
      if (!named && (message.replyToId || message.attachments.some(isImage)))
        access.referenceKind = 'missing';
      return access;
    }
    const quoted = message.attachments.filter(
      (a) =>
        (named || message.replyToId || message.unresolvedQuote) &&
        a.quoted &&
        isImage(a) &&
        (!a.path ||
          a.path === '1' ||
          ((message.replyToId || message.unresolvedQuote) && a.path.startsWith('1.'))),
    );
    const attached = named ? [] : message.attachments.filter((a) => isImage(a) && !a.quoted && !a.path);
    if (!message.replyToId && !message.unresolvedQuote && !quoted.length && !attached.length) return access;
    const parent = message.replyToId ? host.messages.get(message.groupId, message.replyToId) : undefined;
    const originals = parent?.attachments.filter((a) => !a.quoted && !a.path && isImage(a)) ?? [];
    if (!named && attached.length + Math.max(quoted.length, originals.length, digest ? 1 : 0) > 1) {
      access.referenceKind = 'multiple';
      return access;
    }
    const asset = originals[0],
      inline = attached[0] ?? quoted[0];
    if (!named && parent && !asset && !inline && !digest) return access;
    access.referenceKind = attached.length ? 'current' : digest || asset || inline ? 'quote' : 'missing';
    const allowed = () =>
      host === this.current() && this.allowedReply(message.groupId) && (!named || access.registered());
    access.loadReference = async (signal) => {
      if (!this.images || !allowed()) return;
      signal.throwIfAborted();
      // Prefer the confirmed original over an embedded QQ preview. Never
      // substitute another message, the quoted bot's trigger, or a recent photo.
      let bytes: Buffer | undefined;
      if (digest) bytes = (await this.images.read(digest).catch(() => undefined))?.bytes;
      else if (parent && asset)
        bytes = await this.images
          .original(parent, asset.id, this.pendingImages.get(parent), signal)
          .catch(() => undefined);
      if (!bytes && inline) {
        const current = host.messages.get(message.groupId, message.id) ?? message;
        bytes = await this.images.original(current, inline.id, sources, signal);
      }
      signal.throwIfAborted();
      if (bytes && allowed()) {
        this.events.record(
          'live',
          'note',
          named
            ? 'SnapRef · ' + gateLabel(message.groupId) + ' · 已读取引用图，仅用于底图'
            : 'GPT Image · ' + gateLabel(message.groupId) + ' · 已读取改图原图',
        );
        return bytes;
      }
    };
    return access;
  }
}
