import { IdleCache,hour } from '../../shared/idle-cache.js';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import {
  accessSchema,
  credentialsSchema,
  type QQGateway,
  type Peer,
  type ReceiveScope,
} from '../../plugin/qq/gateway.js';
import { InputError } from './lifecycle.js';
import { atomicText, hash } from '../../shared/storage.js';
import { gateLabel, type AdminEvents } from '../events.js';

const modeSchema = z.strictObject({ read: z.boolean(), reply: z.boolean() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const qqPrefs = accessSchema.safeExtend({
  appId: credentialsSchema.shape.appId,
  permissions: z.record(digest, modeSchema).optional(),
});
const peerKey = z.strictObject({
  appId: credentialsSchema.shape.appId,
  kind: z.enum(['group', 'friend']),
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
});

type PeerPolicy = Peer & {
  key: string;
  groupId: string;
  scope: string;
  read: boolean;
  requestedReply: boolean;
};
type Gateway = Pick<QQGateway, 'groupName' | 'groupScope'>;
export interface AccessOptions {
  allowSend: boolean;
  privateOnly: boolean;
  perPeer: boolean;
  ready: () => boolean;
  changed: () => void;
}

export class ConversationAccess {
  official = false;
  sending = false;
  monitoring = false;
  peers: Peer[] = [];
  readonly scopes = new Map<string, ReceiveScope>();
  private onebotRooms:PeerPolicy[]=[];
  private onebotFriends:PeerPolicy[]=[];
  private readonly blocked = new Set<string>();
  private readonly groupNames = new IdleCache<string, { name?: string; refreshAt: number }>(24*hour);
  private readonly index = new Map<string, PeerPolicy>();
  private gateway?: Gateway;
  private suspended?: { sending: boolean; monitoring: boolean };
  private settings: z.infer<typeof qqPrefs> = { appId: '', groups: [], friends: [], gateGroups: [] };

  constructor(
    private readonly file: string,
    private readonly options: AccessOptions,
  ) {
    if (existsSync(file)) this.replace(qqPrefs.parse(JSON.parse(readFileSync(file, 'utf8'))));
  }

  get qq() {
    return this.settings;
  }
  get managed() {
    return this.official && (this.options.perPeer || !!this.settings.permissions);
  }
  get privateOnly() {
    return this.options.privateOnly;
  }

  private replace(settings: z.infer<typeof qqPrefs>) {
    this.settings = settings;
    this.index.clear();
    // Compute stable hashes only when the account or allowlist changes.
    const peers: Peer[] = [
      ...[...settings.groups, ...settings.gateGroups].map((id) => ({ kind: 'group' as const, id })),
      ...settings.friends.map((id) => ({ kind: 'friend' as const, id })),
    ];
    for (const peer of peers) {
      const groupId = ['qq', settings.appId, peer.kind, peer.id].join(':');
      const key = hash(groupId);
      const rule = settings.permissions?.[key];
      this.index.set(groupId, {
        ...peer,
        groupId,
        key,
        scope: key.slice(0, 12),
        read: !!rule?.read,
        requestedReply: !!rule?.reply,
      });
    }
  }

  connect(gateway: Gateway, appId: string) {
    this.official = true;
    if (this.qq.appId !== appId) this.replace({ appId, groups: [], friends: [], gateGroups: [] });
    this.gateway = gateway;
  }

  disconnect(retrying = false) {
    if (!retrying) this.suspended = undefined;
    else if (this.gateway || !this.official) {
      this.suspended ??= { sending: this.sending, monitoring: this.monitoring };
    }
    this.gateway = undefined;
    this.onebotRooms=[];
    this.onebotFriends=[];
    this.groupNames.clear();
    this.scopes.clear();
    this.peers = [];
    this.sending = this.monitoring = false;
  }

  setEnabled(mode: 'monitoring' | 'sending', enabled: boolean) {
    this[mode] = enabled;
    if (this.suspended && !enabled) this.suspended[mode] = false;
  }

  stageOneBotReply(enabled:boolean) {
    if (!this.official && enabled && this.sendEnabled())
      this.suspended={sending:true,monitoring:false};
  }

  resume() {
    const saved = this.suspended;
    this.suspended = undefined;
    if (!saved || this.managed) return;
    this.sending = saved.sending && (!this.official || !!(this.qq.groups.length || this.qq.friends.length));
    this.monitoring = saved.monitoring && this.official && !!this.qq.gateGroups.length;
  }

  // A saved login can be offline before it ever receives READY. Only
  // expose existing grants for the same account, without enabling reads.
  restoring(appId: string) {
    if (this.managed && this.qq.appId === appId && this.index.size && !this.gateway)
      this.suspended ??= { sending: false, monitoring: false };
  }

  get suspendedSending() {
    return !this.managed && (!!this.suspended?.sending || (this.sending && !this.options.ready()));
  }

  get revocationOnly() {
    return this.managed && !this.gateway && !!this.suspended;
  }

  knownGroups() {
    return [...this.index.keys()];
  }
  has(groupId: string) {
    return this.index.has(groupId);
  }
  isBlocked(groupId: string) {
    return this.blocked.has(groupId);
  }

  private readable(row: PeerPolicy) {
    return row.read && !this.blocked.has(row.groupId) && !(this.privateOnly && row.kind === 'group');
  }

  // Only install destinations after the protocol endpoint has proved its
  // identity. Keep them separate from the saved official QQ grants.
  setOneBotRooms(destinations:readonly string[]) {
    this.onebotFriends=[];
    this.onebotRooms=[];
    for (const groupId of destinations) {
      const match=/^ob11:\d+:(group|private):(\d+)$/.exec(groupId);
      if (!match) continue;
      const key=hash(groupId);
      const kind=match[1]==='group'?'group':'friend';
      const target=kind==='group'?this.onebotRooms:this.onebotFriends;
      target.push({kind,id:match[2]!,groupId,key,scope:key.slice(0,12),read:true,requestedReply:false});
    }
  }

  canRead(groupId: string) {
    if (!this.official) return !this.privateOnly && this.onebotRooms.some(r=>r.groupId===groupId) && !this.isBlocked(groupId);
    const row = this.index.get(groupId);
    return this.managed && !!this.gateway && !!row && this.readable(row);
  }

  dialogues(includeSuspended = false) {
    if (!this.official) return this.onebotRooms.filter(row=>this.canRead(row.groupId)).map(row=>({
      ...row,requestedReply:this.sending,reply:this.allowedReply(row.groupId),name:undefined,
    }));
    if (!this.managed || (!this.gateway && !(includeSuspended && this.revocationOnly))) return [];
    const send = !!this.gateway && this.canSend();
    return Array.from(this.index.values(), (row) => {
      const read = this.readable(row);
      return {
        ...row,
        read,
        reply: read && row.requestedReply && send,
        ...(!send && this.replyGranted(row.groupId) && {noticeOnly:true}),
        name: this.groupNames.peek(row.groupId)?.name,
      };
    });
  }

  // Friends are subscription destinations, never group profile or archive scopes.
  watchTargets() {
    const rooms=this.dialogues().filter(row=>row.read);
    if (this.official || this.privateOnly) return rooms;
    return [...rooms,...this.onebotFriends.filter(row=>!this.isBlocked(row.groupId)).map(row=>({
      ...row,reply:this.allowedReply(row.groupId),name:undefined,
    }))];
  }

  activeGroups() {
    if (!this.official) return this.dialogues().map(row=>row.groupId);
    return this.knownGroups().filter((id) => this.canRead(id));
  }

  sync() {
    if (!this.managed) return;
    const rows = this.dialogues();
    this.sending = rows.some((d) => d.reply);
    this.monitoring = rows.some((d) => d.read && !d.reply);
    if (this.monitoring) void this.checkScopes();
    void this.refreshGroupNames();
    this.options.changed();
  }

  refreshIfDue(groupId: string) {
    if (this.managed && (this.groupNames.get(groupId)?.refreshAt ?? 0) <= Date.now())
      void this.refreshGroupNames();
  }

  private async refreshGroupNames() {
    const gateway = this.gateway;
    if (!gateway) return;
    for (const { groupId, id, kind, read } of this.dialogues()) {
      if (gateway !== this.gateway) return;
      if (kind !== 'group' || !read || !this.canRead(groupId)) continue;
      const cached = this.groupNames.get(groupId);
      if (cached && cached.refreshAt > Date.now()) continue;
      const entry = { name: cached?.name, refreshAt: Infinity };
      this.groupNames.set(groupId, entry);
      const name = await gateway.groupName(id);
      if (gateway !== this.gateway || this.groupNames.get(groupId) !== entry) continue;
      entry.refreshAt = Date.now() + (name ? 30 : 5) * 60000;
      if (name && name !== entry.name) {
        entry.name = name;
        this.options.changed();
      }
    }
  }

  canSend() {
    return this.options.ready() && this.sendEnabled();
  }

  private sendEnabled() {
    if (this.privateOnly) return this.official && !!this.gateway && this.qq.friends.length > 0;
    return this.options.allowSend;
  }

  canMonitor() {
    return (
      this.official &&
      !!this.gateway &&
      !this.privateOnly &&
      this.options.ready() &&
      this.qq.gateGroups.length > 0
    );
  }

  async checkScopes() {
    const gateway = this.gateway;
    if (!gateway) return;
    for (const id of this.qq.gateGroups) {
      if (this.gateway !== gateway || !this.monitoring) return;
      if (this.scopes.has(id)) continue;
      const scope = await gateway.groupScope(id);
      if (this.gateway === gateway && this.qq.gateGroups.includes(id) && !this.scopes.has(id)) {
        this.scopes.set(id, scope);
        this.options.changed();
      }
    }
  }

  gateOnly(groupId: string) {
    if (this.managed) return this.canRead(groupId) && !this.replyGranted(groupId);
    const row = this.index.get(groupId);
    return this.official && row?.kind === 'group' && this.qq.gateGroups.includes(row.id);
  }

  allowedReply(groupId: string) {
    return this.options.ready() && this.replyGranted(groupId);
  }

  // Readiness gates new inferences, not the authorization for an already
  // accepted delivery or a fixed offline notice. Never grant a new scope here.
  replyGranted(groupId: string) {
    if (this.isBlocked(groupId) || !this.sendEnabled()) return false;
    if (this.managed)
      return this.canRead(groupId) && !!this.index.get(groupId)?.requestedReply;
    if (!this.sending || this.gateOnly(groupId)) return false;
    if (!this.official) return !this.privateOnly;
    const row = this.index.get(groupId);
    return !!row && (!this.privateOnly || row.kind === 'friend');
  }

  discover(peer: Peer) {
    if (this.peers.some((item) => item.id === peer.id && item.kind === peer.kind)) return;
    this.peers.unshift(peer);
    this.peers.length = Math.min(12, this.peers.length);
    this.options.changed();
  }

  membership(id: string, joined: boolean) {
    const groupId = 'qq:' + this.qq.appId + ':group:' + id;
    this.scopes.delete(id);
    if (!joined) {
      this.blocked.add(groupId);
      this.groupNames.delete(groupId);
      this.peers = this.peers.filter((p) => p.kind !== 'group' || p.id !== id);
      const row=this.index.get(groupId);
      if (row) {
        const next=structuredClone(this.qq);
        if (this.managed) {
          next.permissions={...next.permissions,[row.key]:{read:false,reply:false}};
        } else {
          // Legacy lists grant access by membership alone.
          next.groups=next.groups.filter(value=>value!==id);
          next.gateGroups=next.gateGroups.filter(value=>value!==id);
        }
        // Revoke locally even if the operator must repair a read-only disk.
        this.replace(next);
        atomicText(this.file,JSON.stringify(next,null,2)+'\n');
      }
    } else if (!this.has(groupId)) this.discover({ kind: 'group', id });
    return groupId;
  }

  setMode(body: unknown) {
    if (!this.managed || (!this.gateway && !this.revocationOnly)) throw new InputError('请先上线官方机器人。');
    const input = peerKey.extend(modeSchema.shape).parse(body);
    if (input.appId !== this.qq.appId) throw new InputError('机器人账号已切换。');
    const { kind, id, read } = input;
    const reply = this.revocationOnly && !read ? false : input.reply;
    const groupId = ['qq', input.appId, kind, id].join(':');
    const key = hash(groupId);
    const old = this.index.get(groupId);
    if (this.revocationOnly && (!old || (read && (!old.read || reply)))) {
      throw new InputError('自动重连期间仅可撤销已有权限。');
    }
    if (!old && !this.peers.some((p) => p.kind === kind && p.id === id)) throw new InputError('未知会话。');
    if (read && this.privateOnly && kind === 'group') throw new InputError('当前仅授权私聊。');
    if (read && reply && !this.canSend()) throw new InputError('当前进程未授权发送或模型未就绪。');
    const next = structuredClone(this.qq);
    if (kind === 'group') {
      next.groups = next.groups.filter((i) => i !== id);
      next.gateGroups = next.gateGroups.filter((i) => i !== id);
      (reply ? next.groups : next.gateGroups).push(id);
    } else if (!next.friends.includes(id)) next.friends.push(id);
    next.permissions = { ...next.permissions, [key]: { read, reply } };
    const checked = qqPrefs.parse(next);
    atomicText(this.file, JSON.stringify(checked, null, 2) + '\n');
    this.replace(checked);
    if (!this.revocationOnly) this.blocked.delete(groupId);
    this.peers = this.peers.filter((p) => p.id !== id || p.kind !== kind);

    return { groupId, read, reply, cancel: !!old && (old.requestedReply !== reply || !read) };
  }

  replaceLegacy(body: unknown) {
    if (!this.gateway) throw new InputError('请先连接 QQ 官方机器人。');
    const access = accessSchema.safeParse(body);
    if (!access.success) throw new InputError('请检查 OpenID 格式，回复群和仅门控群不能重复。');
    if (this.qq.gateGroups.length && !Object.hasOwn(body as object, 'gateGroups')) {
      throw new InputError('页面版本已过期，请刷新。仅门控群已保留。');
    }
    if (access.data.groups.some((id) => this.qq.gateGroups.includes(id))) {
      throw new InputError('禁止直接把仅门控群改为自动回复。请先单独移出名单并保存。');
    }
    const next = { appId: this.qq.appId, ...access.data };

    atomicText(this.file, JSON.stringify(next, null, 2) + '\n');
    const previous = this.knownGroups().filter((id) => !this.gateOnly(id));
    this.replace(next);
    for (const group of this.knownGroups()) this.blocked.delete(group);
    this.sending = this.monitoring = false;
    return previous.filter((id) => !this.has(id) || this.gateOnly(id));
  }

  observations(decisions: AdminEvents['decisions']) {
    const rows = this.managed
      ? this.dialogues().filter((d) => d.read && !d.reply)
      : this.qq.gateGroups.map((id) => ({ id, scope: gateLabel('qq:' + this.qq.appId + ':group:' + id) }));
    return rows.map(({ id, scope: label }) => ({
      label,
      scope: this.scopes.get(id) ?? 'unknown',
      ...(decisions.get(label) ?? { passed: 0, skipped: 0, messages: 0 }),
    }));
  }
}
