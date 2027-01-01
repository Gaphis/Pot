import { actionSource } from '../../shared/content.js';
import { channelFor, isGroup } from '../../shared/channel.js';
import type { ContextInput } from '../agents.js';
import type { Message } from '../contracts.js';
import type { Delegations } from '../delegations.js';
import type { DrawingQueues } from '../drawings.js';
import { isImage } from '../image-query.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import { toolModel, permitted, type ToolPolicy } from '../tools.js';
import { researchMode } from './page-targets.js';

// These flags describe what can be offered. Dispatch still checks live policy.
export function turnCapabilities(
  triggers:Message[], replying:boolean, policy:ToolPolicy,
  ports:Pick<HarnessPorts,'models'|'profiles'|'archive'|'profileEnabled'|'search'|'schedules'|
    'detailReady'|'inspect'|'researchInChat'|'research'|'researchAvailable'|'web'|'canDraw'>,
  drawings:Pick<DrawingQueues,'regularAvailable'>,
) {
  const last=triggers.at(-1)!;
  const {models,profiles}=ports;
  const context:Partial<ContextInput>={};
  const enabled = (name:string) => permitted(policy,last.groupId,name,toolModel(models));
  context.historyEnabled = replying && !!ports.archive && isGroup(last.groupId);
  context.fuzzyEnabled = context.historyEnabled && models.roleReady('rag');
  context.topicEnabled = context.fuzzyEnabled && !!ports.archive?.topicSources;
  context.profileEnabled = enabled('recall_memory') && ports.profileEnabled?.(last.groupId);
  context.ragEnabled = replying && enabled('recall_memory') &&
    ((!!profiles && context.profileEnabled !== false &&
      profiles.available?.(last.groupId,last.userId)!==false) ||
      (!!ports.search && ports.search.available?.(last.groupId)!==false && models.roleReady('rag')));
  context.scheduleEnabled = replying && !!ports.schedules &&
    (enabled('schedule_create') || enabled('schedule_list'));
  context.detailEnabled = replying && enabled('inspect_image') &&
    !!ports.inspect && (ports.detailReady?.() ?? models.roleReady('detail'));
  if (replying && enabled('web_research') && ports.researchInChat !== false && ports.research)
    Object.assign(context,researchMode(triggers,ports.researchAvailable));
  context.webEnabled = replying && enabled('web_research') && !ports.research && !!ports.web;
  if (context.webEnabled) context.researchEnabled=true;
  context.drawEnabled =
    replying && enabled('draw') &&
    (ports.canDraw?.(last.groupId) ?? true) &&
    drawings.regularAvailable;
  return context;
}

export function prepareReply(
  turn:SelectedTurn, ports:Pick<HarnessPorts,'tools'|'cardAvailable'|'readCard'|'researchAvailable'|'voice'|'canSendMedia'>,
  delegations:Pick<Delegations,'current'>, queues:Pick<DrawingQueues,'defaultModel'|'defaultAcceptsReference'>,
) {
  const { context, last } = turn;
  const { userId } = last;
  context.tools = ports.tools;
  const channel=channelFor(last.groupId);
  if (channel.scopeKind==='group' && channel.mentions) {
    context.mentionOptions=context.triggers.flatMap((message,source)=>
      message.groupId===last.groupId && message.scopeKind==='group' &&
        (channel.mentions==='sender' || message.segments) && actionSource(message)
        ? [{source,...(message.mentionTarget && {mentioned:true as const})}] : []);
  }
  context.shareEnabled = !!ports.readCard && ports.cardAvailable?.()!==false && ports.researchAvailable?.(true)!==false;
  context.voiceEnabled = ports.canSendMedia?.('audio')!==false && !!ports.voice && ports.voice.available?.() !== false && channel.voice;
  context.scheduleEnabled =
    context.scheduleEnabled &&
    context.triggers.every(m => m.userId===userId && actionSource(m));
  const pending = delegations.current(last);
  if (pending.length) context.pendingTasks = pending;
  if (context.drawEnabled) {
    context.drawOptions = context.triggers.flatMap((m, source) => {
      if (!actionSource(m)) return [];
      const access = turn.access.get(m);
      if (queues.defaultModel && !access?.registered()) return [];
      const reference =
        access?.referenceKind ??
        (access?.loadReference
          ? 'quote'
          : m.unresolvedQuote || m.attachments.some(isImage)
            ? 'missing'
            : 'none');
      if ((reference==='current' || reference==='quote') && !queues.defaultAcceptsReference) {
        context.unsupportedEdits ??= [];
        context.unsupportedEdits.push(source);
        return [];
      }
      return [{ source, reference }];
    });
  }
}
