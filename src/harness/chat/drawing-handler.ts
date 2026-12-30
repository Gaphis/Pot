import { toolModel, permitted } from '../tools.js';
import type { Config, Delivery, Segment, Message } from '../contracts.js';
import type { GateHistory } from '../gate-history.js';
import type { Conversations } from './conversations.js';
import type { ImagePreparation } from './image-preparation.js';
import type { DrawAccess, DrawingRequest } from '../commands.js';
import type { DrawingQueues } from '../drawings.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import type { Outcome } from '../scheduler.js';
import { BridgeError } from '../../shared/errors.js';
import { passiveUntil,resultTarget } from '../qq-reply.js';

type DrawingPorts = Pick<HarnessPorts, 'models' | 'output' | 'gateOnly' | 'canDraw' | 'drawingImages'>;

// Both slash commands and Main use the same admission and delivery rules.
export class DrawingHandler {
  constructor(
    private readonly config: Pick<Config, 'drawing' | 'tools'>,
    private readonly ports: DrawingPorts,
    readonly queues: DrawingQueues,
    private readonly history: Pick<Conversations, 'mainFor' | 'delivered'>,
    private readonly images: Pick<ImagePreparation, 'register' | 'describeLater'>,
    private readonly agents:import('../tasks/agent.js').TaskAgents,
  ) {}
  private async indexImage(message: Message, data: Buffer, signal: AbortSignal) {
    const cache = this.ports.drawingImages;
    if (!cache || signal.aborted) return;
    const prepare = await cache.bindDrawing(message, data);
    if (prepare && !signal.aborted && (this.ports.canDraw?.(message.groupId) ?? true)) {
      this.images.register(message, prepare);
      this.images.describeLater(message);
    }
  }

  private allowed(group:string) {
    return permitted(this.config.tools,group,'draw',toolModel(this.ports.models)) &&
      this.ports.gateOnly?.(group)===undefined && (this.ports.canDraw?.(group)??true);
  }

  async retrieve(request: Message, access: DrawAccess | undefined, signal: AbortSignal): Promise<Outcome> {
    const { groupId, id } = request;
    if (!this.allowed(groupId)) return 'skipped';
    const send = (segments:Segment[],named=false,current=()=>true)=>this.ports.output.send(
      {groupId,replyToId:id,sourceIds:[id],segments},signal,()=>{
        signal.throwIfAborted();
        if (!current() || !this.allowed(groupId) || (named && !access?.registered()))
          throw new BridgeError('QQ_DENIED','Drawing access revoked.');
      });
    let delivered: { history: GateHistory; image: Buffer; receipt: Delivery | void; description?: string } | undefined;
    const found = await this.queues.results.retrieve(request, access?.registered() ?? false, async (image,named,current) => {
      signal.throwIfAborted();
      const history = this.history.mainFor(groupId);
      const description = this.ports.drawingImages?.cachedDrawing(groupId, image);
      const receipt = await send([{ type: 'image', data: image }],named,current);
      delivered = { history, image, receipt, description };
    });
    // Consume the result upon delivery, even if later history enrichment fails.
    if (delivered) {
      const {history, image, receipt, description} = delivered;
      const message = this.history.delivered(groupId, history, receipt, '〔图片〕', id,
        [{ id: 'drawing', kind: 'image', description }]);
      if (message) await this.indexImage(message, image, signal);
    }
    if (!found) await send([{ type: 'text', text: '当前会话没有你可领取的成图。' }]);
    return 'replied';
  }

  async submit(
    request: DrawingRequest,
    access: DrawAccess | undefined,
    signal: AbortSignal,
    timestamp: number,
    delegation?: { ack: string; history: GateHistory; mode: 'generate' | 'edit'; trackReply: SelectedTurn['trackReply'] },
  ): Promise<Outcome> {
    signal.throwIfAborted();
    if (!this.allowed(request.groupId))
      return 'skipped';
    const originalProvider=this.config.tools.providers.draw;
    const usesDefault=!request.model;
    const selected = usesDefault && this.queues.defaultModel;
    if (selected) {
      if (!access?.registered()) {
        if (this.ports.canDraw?.(request.groupId) ?? true)
          await this.ports.output.send({groupId:request.groupId,replyToId:request.messageId,
            sourceIds:[request.messageId],segments:[{type:'text',text:'当前绘图模型需要先注册。'}]},signal);
        return 'replied';
      }
      const prompt = /^\d+\s*[xX×]\s*\d+\s+/.test(request.prompt) ? request.prompt : '1024x1024 '+request.prompt;
      request = {...request,model:selected,prompt};
    }
    const { groupId, messageId: id, model } = request;
    const deadline = passiveUntil(groupId, timestamp);
    const checkWindow = () => {
      if (deadline !== undefined && Date.now() >= deadline)
        throw new BridgeError('QQ_REPLY_EXPIRED', 'Passive drawing reply expired.');
    };
    checkWindow();
    const supportsReference=this.queues.acceptsReference(request);
    const loadReference = supportsReference ? access?.loadReference : undefined;
    const allowed=()=>this.allowed(groupId) && (!model || !!access?.registered());
    const send = async (
      segments: Segment[], sequence: 1 | 2, abort: AbortSignal, quote = false, description?: string, acknowledgement?: true,
    ) => {
      if (sequence === 2) await this.queues.waitForTransport(abort);
      abort.throwIfAborted();
      if (!allowed()) return;
      if (sequence===1) checkWindow();
      const target=sequence===2 ? resultTarget(groupId,id,timestamp,access?.reference) :
        {replyToId:id,sequence,reference:quote ? access?.reference : undefined};
      const receipt = await this.ports.output.send(
        {groupId,...target,sourceIds:[id],segments,...(acknowledgement && {acknowledgement})},
        abort,()=>{if (!allowed()) throw new BridgeError('QQ_DENIED','Drawing access revoked.');},
      );

      if (!delegation) return;
      const text = segments.map((s) => (s.type === 'text' ? s.text : '〔图片〕')).join(' ');
      const image = segments.find((s) => s.type === 'image');
      const attachments = image ? [{ id: 'drawing', kind: 'image', description }] : [];
      const message = this.history.delivered(groupId, delegation.history, receipt, text, id, attachments);
      if (message) delegation.trackReply(message);
      if (message && image && allowed()) await this.indexImage(message, image.data, abort);
    };
    const text = (content: string): Segment => ({ type: 'text', text: content });
    if (!allowed()) return 'skipped';
    if (usesDefault && !supportsReference && (delegation?.mode==='edit' || access?.loadReference ||
        access?.referenceKind==='current' || access?.referenceKind==='quote')) {
      await send([text('当前默认绘图模型不支持改图，可以改用支持参考图的模型。')],1,signal,true);
      return 'replied';
    }
    if (
      usesDefault &&
      (request.prompt.length > 12000 ||
        access?.referenceKind === 'multiple' ||
        (delegation?.mode === 'edit' && !loadReference) ||
        access?.referenceKind === 'missing')
    ) {
      const message =
        request.prompt.length > 12000
          ? '提示词过长，请缩短后重试。'
          : access?.referenceKind === 'multiple'
            ? '请只附上或引用一张要编辑的原图。'
            : '未能读取引用的原图，请重新附上或引用单张图片。';
      await send([text(message)], 1, signal, true);
      return 'replied';
    }
    const prepared = await this.queues.prepare(request, signal, !!loadReference);
    signal.throwIfAborted();
    if (!allowed() || (usesDefault && originalProvider!==this.config.tools.providers.draw)) return 'skipped';
    if ('error' in prepared) {
      await send([text(prepared.error)], 1, signal);
      return 'replied';
    }
    const { prompt } = prepared;
    const say = async (
      stage: 'accepted' | 'finished' | 'full',
      waiting: number,
      abort: AbortSignal,
      image?: Buffer,
    ) => {
      const cached = image && this.ports.drawingImages?.cachedDrawing(groupId, image);
      try {
        return await this.ports.models.drawingText(stage, prompt, waiting, abort, image, groupId, cached);
      } catch (error) {
        abort.throwIfAborted();
        this.queues.results.issue(request, 'caption', error);
        const fallback = { accepted: '这张图我接下了。', finished: '画好了。', full: '绘图队列已经满了，请稍后再试。' };
        return { text: fallback[stage], description: cached };
      }
    };
    const ticket = this.queues.offer(
      prepared,
      allowed,
      async (image, abort) => {
        abort.throwIfAborted();
        if (!allowed()) return;
        if (!image) {
          const failure =
            loadReference && !prepared.referenceImage
              ? '未能读取引用的原图，请重新引用本会话中的图片。'
              : '绘图任务未完成，请稍后再试。';
          await send([text(failure)], 2, abort);
          return;
        }
        const segments: Segment[] = [];
        const caption = model ? undefined : await say('finished', 0, abort, image);
        if (caption) segments.push(text(caption.text));
        segments.push({ type: 'image', data: image });
        await send(segments, 2, abort, false, caption?.description);
      },
      delegation ? loadReference : undefined,
      (abort,render)=>this.agents.run('draw',request,abort,(signal,run)=>render(signal,this.config.tools.reuse.draw===false?run?.session:undefined)),
    );
    if (ticket.status === 'cooldown') return 'skipped';
    if (ticket.status === 'unavailable') {
      await send(
        [text(model ? '指定的绘图模型暂不可用。' : '默认绘图服务尚未配置，暂时无法画图。')],
        1,
        signal,
      );
    } else if (ticket.status === 'full') {
      const reason = await say('full', this.config.drawing.maxWaiting, signal);
      await send([text(reason.text)], 1, signal, true);
    } else if (ticket.status === 'accepted') {
      try {
        // Explicit /draw commands validate references before saying they started.
        // A Main delegation acknowledges the request before loading the file.
        if (!delegation && loadReference) {
          if (!allowed()) {
            ticket.cancel();
            return 'skipped';
          }
          const original = await loadReference(signal).catch(() => undefined);
          signal.throwIfAborted();
          if (!original) {
            ticket.cancel();
            await send([text('未能读取引用的原图，请重新引用本会话中的图片。')], 1, signal);
            return 'replied';
          }
          prepared.referenceImage = original;
        }
        const ack = delegation?.ack ?? (model
          ? '已开始绘图'
          : (await say('accepted', ticket.waiting, signal)).text);
        await send([text(ack)], 1, signal, !model,undefined,true);
        signal.throwIfAborted();
        if (!allowed()) {
          ticket.cancel();
          return 'skipped';
        }
        ticket.start();
      } catch (err) {
        ticket.cancel();
        throw err;
      }
    }
    return 'replied';
  }
}
