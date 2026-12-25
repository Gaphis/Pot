import { channelFor, isGroup } from '../../shared/channel.js';
import type { ContextInput } from '../agents.js';
import type { Message } from '../contracts.js';
import type { Delegations } from '../delegations.js';
import type { DrawingQueues } from '../drawings.js';
import { isImage } from '../image-query.js';
import type { HarnessPorts, SelectedTurn } from '../ports.js';
import { permitted, type ToolPolicy } from '../tools.js';
import { researchMode } from './page-targets.js';

// These flags describe what can be offered. Dispatch still checks live policy.
export function gateCapabilities(
  triggers:Message[], replying:boolean, policy:ToolPolicy,
  ports:Pick<HarnessPorts,'models'|'profiles'|'archive'|'profileEnabled'|'search'|'schedules'|
    'inspect'|'researchInChat'|'research'|'researchAvailable'|'web'|'canDraw'>,
  drawings:Pick<DrawingQueues,'regularAvailable'>,
) {
  const last=triggers.at(-1)!;
  const {models,profiles}=ports;
  const context:Partial<ContextInput>={};
  const enabled = (name:string) => permitted(policy,last.groupId,name,models.mainModelKey);
  context.historyEnabled = replying && !!ports.archive && isGroup(last.groupId);
  context.fuzzyEnabled = context.historyEnabled && models.roleReady('rag');
  context.profileEnabled = enabled('recall_memory') && ports.profileEnabled?.(last.groupId);
  context.ragEnabled = replying && enabled('recall_memory') &&
    ((!!profiles && context.profileEnabled !== false &&
      triggers.some(m=>profiles.available?.(m.groupId,m.userId)!==false)) ||
      (!!ports.search && ports.search.available?.(last.groupId)!==false && models.roleReady('rag')));
  context.scheduleEnabled = replying && !!ports.schedules &&
    (enabled('schedule_create') || enabled('schedule_list'));
  context.detailEnabled = replying && enabled('inspect_image') &&
    !!ports.inspect && models.roleReady('detail');
  if (replying && enabled('web_research') && ports.researchInChat !== false && ports.research)
    Object.assign(context,researchMode(triggers,ports.researchAvailable));
  context.webEnabled = replying && enabled('web_research') && !ports.research && !!ports.web;
  context.drawEnabled =
    replying && enabled('draw') &&
    (ports.canDraw?.(last.groupId) ?? true) &&
    drawings.regularAvailable;
  return context;
}

export function prepareReply(
  turn:SelectedTurn, ports:Pick<HarnessPorts,'tools'|'readCard'|'researchAvailable'|'voice'|'stickers'>,
  delegations:Pick<Delegations,'current'>, queues:Pick<DrawingQueues,'defaultModel'|'defaultAcceptsReference'>,
) {
  const { context, last } = turn;
  const { userId } = last;
  context.tools = ports.tools;
  context.shareEnabled = !!ports.readCard && ports.researchAvailable?.(true)!==false;
  const sticker = ports.stickers?.status?.(last.groupId) ??
    (ports.stickers?.available(last.groupId) ? 'ready' : 'off');
  context.stickerEnabled = sticker!=='off';
  context.stickerCooling = sticker==='cooldown';
  context.voiceEnabled = !!ports.voice && ports.voice.available?.() !== false && channelFor(last.groupId).voice;
  context.scheduleEnabled =
    context.scheduleEnabled &&
    context.triggers.every(
      (m) =>
        !m.isSelf &&
        m.userId === userId &&
        !m.clipped &&
        m.text.trim() &&
        !['@', '〔引用消息〕', '〔聊天记录〕', '〔合并转发〕'].includes(m.text.trim()),
    );
  const pending = delegations.current(last);
  if (pending.length) context.pendingTasks = pending;
  if (context.drawEnabled) {
    context.drawOptions = context.triggers.flatMap((m, source) => {
      if (
        m.clipped ||
        m.isSelf ||
        !m.text.trim() ||
        ['@', '〔引用消息〕', '〔聊天记录〕'].includes(m.text.trim())
      )
        return [];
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
