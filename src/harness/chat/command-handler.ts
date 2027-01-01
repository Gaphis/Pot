import { BridgeError } from '../../shared/errors.js';
import { executeCommand, type Command, type DrawAccess, type PersonalityPermit } from '../commands.js';
import type { Message, Segment } from '../contracts.js';
import type { DrawingHandler } from './drawing-handler.js';
import type { Delegations } from '../delegations.js';
import type { HarnessPorts } from '../ports.js';
import type { Scheduler, Outcome } from '../scheduler.js';
import { validPersonality } from '../personality.js';
import { messageOrigin } from '../turn.js';
import { usageSegments } from './usage-card.js';

type CommandPorts = Pick<
  HarnessPorts,
  'models' | 'schedules' | 'gateOnly' | 'canReply' | 'onlineSince' | 'personality' | 'output' | 'groupUsage'
>;
const drawAdmission = Symbol('draw-admission');
export class CommandHandler {
  private readonly startedAt = Date.now();
  constructor(
    private readonly ports: CommandPorts,
    private readonly drawing: DrawingHandler,
    private readonly delegations: Delegations,
    private readonly status:(message:Message,access?:DrawAccess)=>string,
  ) {}

  // Command inputs stay out of history. A successfully reclaimed image is an ordinary bot reply.
  enqueue(scheduler: Scheduler, message: Message, command: Command, drawAccess?: DrawAccess) {
    const { groupId, id } = message;
    const permit = command.name === 'update' ? this.ports.personality?.(message) : undefined;
    // Token claims and drawing reservations share state across conversations.
    // Serialize admission only, leaving rendering and ordinary chat independent.
    return scheduler.schedule(
      'command',
      groupId,
      [id],
      async (signal) => {
        if (this.ports.gateOnly?.(groupId) !== undefined) return 'observed';
        // Recheck before any queued command can consume a draw credential
        // or mutate a timer. Model health is separate from this grant.
        if (this.ports.canReply?.(groupId)===false) return 'skipped';
        if (command.name === 'update')
          return this.updatePersonality(message, command.argument, permit, signal);
        if (command.name === 'draw' && /^result$/i.test(command.argument)) {
          if (message.clipped) return 'skipped';
          return this.drawing.retrieve(message, drawAccess, signal);
        }
        const result = await executeCommand(
          command,
          message,
          {
            models: this.ports.models,
            toolStatus:()=>this.status(message,drawAccess),
            usage:()=>usageSegments(groupId,this.ports,signal),
            schedules: this.ports.schedules,
            onlineSince: this.ports.onlineSince?.() ?? this.startedAt,
            drawingConfigured: this.drawing.queues.configured,drawingHelp:this.drawing.queues.help,
            endpoints: this.drawing.queues.endpoints,
            drawAccess,
          },
          signal,
        );
        signal.throwIfAborted();
        if (!Array.isArray(result)) return this.drawing.submit(result, drawAccess, signal, message.timestamp);
        const segments = result;
        if (!segments.length) return 'skipped';
        if (command.name === 'status' && !command.argument) {
          const pending = this.delegations.current(message);
          const first = segments[0];
          if (first?.type === 'text' && pending.length) first.text += '\n' + pending.join('\n');
        }
        if (this.ports.gateOnly?.(groupId) !== undefined) return 'observed';
        if (this.ports.canReply?.(groupId)===false) return 'skipped';
        await this.ports.output.send({ groupId, replyToId: id, sourceIds: [id], segments,
          ...(command.name==='usage' && {localReport:true as const}) }, signal);
        return 'replied';
      },
      { origin:messageOrigin([message],'command'),resource: command.name === 'draw' && !/^result$/i.test(command.argument) &&
        this.drawing.queues.configured ? drawAdmission : undefined },
    ).id;
  }

  private async updatePersonality(
    message: Message,
    argument: string,
    permit: PersonalityPermit | undefined,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const { groupId, id } = message;
    const allowed = () =>
      !!permit?.valid() &&
      this.ports.gateOnly?.(groupId) === undefined &&
      (this.ports.canReply?.(groupId) ?? true);
    if (!permit || !allowed()) return 'skipped';
    const sourceIds = [id];
    const send = async (segments: Segment[], abort: AbortSignal, sequence?: 1 | 2) => {
      abort.throwIfAborted();
      if (!allowed()) throw new BridgeError('QQ_DENIED', 'Permission revoked.');
      await this.ports.output.send({groupId,replyToId:id,sourceIds,segments,sequence,
        ...(sequence===1 && {acknowledgement:true as const})},abort,()=>{
        abort.throwIfAborted();
        if (!allowed()) throw new BridgeError('QQ_DENIED','Permission revoked.');
      });
    };
    const request = /^personality\s+([\s\S]+)$/i.exec(argument)?.[1]?.trim();
    if (
      !request ||
      !validPersonality(request) ||
      message.clipped ||
      message.unresolvedQuote ||
      message.replyToId ||
      message.quoteSourceId ||
      message.embedded?.length ||
      message.attachments.length
    ) {
      await send(
        [
          {
            type: 'text',
            text: '请单独发送 /update personality 新人设或修改要求，限 8192 字，不要引用或附带文件。',
          },
        ],
        signal,
      );
      return 'replied';
    }
    let restart: (() => void) | undefined;
    return this.delegations.submit(
      {
        message,
        sourceIds,
        name: '人设更新',
        allowed,
        send,
        acknowledgement: '我先核对一下人设，保存成功后会自动重启。',
        run: async (abort, progress) => {
          progress('personality');
          const result = await permit.apply(request, abort);
          restart = result.restart;
          return [{ type: 'text', text: result.text }];
        },
        // A committed update must load even if the final receipt is lost.
        settled: () => {
          if (restart) setImmediate(restart);
        },
      },
      signal,
    );
  }
}
