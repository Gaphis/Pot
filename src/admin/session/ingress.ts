import { parseCommand, redactConversation } from '../../harness/commands.js';
import { messageSchema, type Message } from '../../harness/contracts.js';
import type { DrawingQueues } from '../../harness/drawings.js';
import type { Harness } from '../../harness/harness.js';
import type { SenderInfo, ImageSource } from '../../shared/channel.js';
import type { ConversationAccess } from '../transport/access.js';
import { gateLabel, type AdminEvents } from '../events.js';
import type { ImageView } from '../images.js';
import type { MemberDirectory } from '../members.js';
import type { PersonalityUpdates } from '../personality.js';
import type { GroupArchive } from '../../harness/group-archive.js';
import { isProfileCommand, type ProfileManager } from '../profiles.js';
import type { SessionMedia } from './media.js';

interface IngressOptions {
  access: ConversationAccess;
  events: AdminEvents;
  members: MemberDirectory;
  personality?: PersonalityUpdates;
  profiles: ProfileManager;
  archive: GroupArchive;
  media: SessionMedia;
  drawings: DrawingQueues;
  ready: () => boolean;
}

export class MessageIngress {
  private readonly passiveIds = new Set<string>();
  constructor(private readonly options: IngressOptions) {}

  private remember(key: string) {
    this.passiveIds.add(key);
    if (this.passiveIds.size > 2048) this.passiveIds.delete(this.passiveIds.values().next().value!);
  }

  receive(host: Harness, input: Message, sources?: ImageSource[], sender?: SenderInfo, draining=false) {
    const { access: policy, events, members, personality, profiles, media, drawings, ready } = this.options;
    if (!host || input.isSelf) return;
    try {
      // Commands, redaction and storage also run for messages that never
      // reach Harness.receive. Apply transport defaults before any of them.
      const message=messageSchema.parse(input);
      const archivedImage = (reference?: string) => {
        const images = this.options.archive.quote(message, reference)?.images;
        return images?.length === 1 ? images[0] : undefined;
      };
      const observing = policy.gateOnly(message.groupId);
      const active = !draining && ready() && (policy.managed
        ? policy.canRead(message.groupId)
        : observing
          ? policy.monitoring && policy.canMonitor()
          : policy.allowedReply(message.groupId));
      const key = JSON.stringify([message.groupId, message.id]);
      if (this.passiveIds.has(key) || host.messages.get(message.groupId, message.id)) return;
      const command = parseCommand(message);
      if (command) {
        if (draining) return;
        if (this.options.archive.recalled(message.groupId,message.id)) return;
        host.repeater.interrupt(message.groupId);
        // Remember received IDs across automatic reconnects without keeping the
        // command body, even when it was received in a read-only conversation.
        this.remember(key);
        events.counts.received++;
        const title = '超级门控 · ' + gateLabel(message.groupId) + ' · /' + command.name;
        if (!policy.allowedReply(message.groupId))
          return events.record('live', 'note', title + ' · 未授权回复，已跳过');
        if (command.name === 'update') {
          if (!personality?.permit(message))
            return events.record('live', 'note', title + ' · 未授权或重复更新，已跳过');
          if (sender?.refs?.parent || sender?.ambiguousTarget || sender?.targets?.length)
            return events.record('live', 'note', title + ' · 含引用或其他提及，已跳过');
        }
        // Resolve the command's parent without indexing its own prompt or token.
        const digest =
          command.name === 'draw' && policy.official
            ? media.quotes.route(message, { parent: sender?.refs?.parent }) ?? archivedImage(sender?.refs?.parent)
            : undefined;
        const access =
          command.name === 'draw'
            ? media.drawAccess(
                policy.official,
                host,
                message,
                sources,
                sender,
                digest,
                command.argument.startsWith('#'),
              )
            : undefined;
        const result = host.receive(message, undefined, access);
        events.record('live', 'note', title + (result.status === 'queued' ? ' · 已分派' : ' · 已跳过'));
        return;
      }
      redactConversation(message);
      const profileCommand = policy.managed && isProfileCommand(message.text);
      if (policy.managed && !profileCommand && sender?.targets?.length) {
        const targets=new Set(sender.targets);
        message.text=message.text.replace(/<@!?([a-zA-Z0-9_-]+)>/g,
          (raw,id)=>targets.has(id) ? '〔@群成员〕' : raw);
      }
      // Persist before the gate, profile extraction and overload checks. A
      // replay after reconnect or restart must not trigger a second answer.
      if (draining && profileCommand) return;
      if (!profileCommand &&
          !this.options.archive.receive(message, sender?.refs, sender?.audioCount)) return;
      const member = policy.official
        ? members.observe(message.groupId, message.userId, message.timestamp ?? Date.now(), sender)
        : undefined;
      if (member?.name) message.senderName = member.name;
      if (!draining && policy.managed && profiles.accept(message, sender)) {
        host.repeater.interrupt(message.groupId);
        this.remember(key);
        events.counts.received++;
        events.changed();
        return;
      }
      const digest = active && policy.official ? media.quotes.route(message, sender?.refs) ?? archivedImage() : undefined;
      const views: ImageView[] = [];
      if (active) {
        const prepare = policy.official ? media.prepare(host, sources, observing, views) : undefined;
        const access =
          policy.official && policy.allowedReply(message.groupId)
            ? drawings.regularAvailable
              ? media.drawAccess(true, host, message, sources, sender, digest)
              : sender?.replyIndex ? {reference:sender.replyIndex, registered:()=>false, register:()=>false} : undefined
            : undefined;
        const result = host.receive(message, prepare, access,sender?.documents);
        if (result.status === 'duplicate') return;
        // Commands can run ahead of the aggregation window and image analysis.
        const stored =
          prepare && result.status !== 'overloaded' && host.messages.get(message.groupId, message.id);
        if (stored && sources) media.track(stored, sources);
      } else {
        host.repeater.interrupt(message.groupId);
        this.remember(key);
        if (!draining && !ready() && policy.replyGranted(message.groupId))
          host.modelUnavailable(message);
      }
      events.counts.received++;
      const label = message.explicit
        ? '好友 ' + message.userId
        : '群 ' + message.groupId.split(':').at(-1) + ' · ' + message.userId;
      const channel = message.explicit ? '私聊' : observing ? '仅门控' : '群聊';
      const senderLabel = member
        ? [channel, gateLabel(message.groupId), member.name, member.id].filter(Boolean).join(' · ')
        : label;
      events.record(
        'live',
        'user',
        message.text || '〔附件〕',
        senderLabel,
        active && media.images && sources?.length ? views : undefined,
        message.embedded?.length
          ? {
              rows: message.embedded,
              clipped: !!message.clipped,
              attachments: message.attachments.flatMap((a) =>
                a.path ? [{ path: a.path, kind: a.kind }] : [],
              ),
            }
          : undefined,
      );
    } catch {
      events.record('log', 'error', '跳过无效事件。');
    }
  }
}
