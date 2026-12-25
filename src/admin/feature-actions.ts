import type { Config } from '../harness/contracts.js';
import type { ToolSettings } from './tool-settings.js';
import type { InterestSettings } from './interest-settings.js';
import { saveProfileLimit } from './profile-settings.js';
import { factText } from '../harness/profile.js';
import { z } from 'zod';
import type { DrawingQueues } from '../harness/drawings.js';
import type { ModelRouter } from '../harness/models.js';
import { account } from '../plugin/onebot11/codec.js';
import { InputError, type Connection } from './transport/lifecycle.js';
import type { ConversationAccess } from './transport/access.js';
import { drawToken, type DrawTokens } from './draw-tokens.js';
import type { AdminEvents } from './events.js';
import { memberKey, type MemberDirectory } from './members.js';
import type { PersonalityUpdates } from './personality.js';
import type { ProfileManager } from './profiles.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const profileKey = z.strictObject({ group: digest, key: digest });

export function personalityActions(
  personality: PersonalityUpdates | undefined,
  members: MemberDirectory,
  connection: Connection,
  access: ConversationAccess,
  events: AdminEvents,
) {
  return {
    'personality-grant': (body: unknown) => {
      if (!personality || !connection.identity || connection.phase !== 'online')
        throw new InputError('请先连接机器人。');
      const bot = (access.official ? 'qq:' : 'ob11:') + connection.identity.id;
      const input = z
        .union([
          z.strictObject({ bot: z.string(), group: digest, id: z.string().regex(/^#[a-zA-Z0-9_-]{12}$/) }),
          z.strictObject({
            bot: z.string(),
            userId: z
              .string()
              .trim()
              .regex(/^[a-zA-Z0-9_-]{1,80}$/),
          }),
        ])
        .parse(body);
      if (input.bot !== bot) throw new InputError('账号已切换，请刷新页面。');
      if ('group' in input) {
        const d = access.official && access.dialogues().find((row) => row.key === input.group && row.read);
        const key = d && members.resolve(d.groupId, input.id);
        if (!d || !key) throw new InputError('未找到该会话中的发言者。');
        personality.grant(d.groupId, key);
      } else {
        if (!access.official && !account.safeParse(input.userId).success)
          throw new InputError('请输入有效的 QQ 号。');
        const source = bot + ':account';
        personality.grant(source, memberKey(source, input.userId));
      }
      events.record('log', 'system', '已在本机授权账号更新机器人全局人设。');
      return;
    },
    'personality-revoke': (body: unknown) => {
      if (!personality) throw new InputError('当前服务未配置人格更新。');
      const { grant } = z.strictObject({ grant: z.uuid() }).parse(body);
      personality.revoke(grant);
      events.record('log', 'system', '已撤销人格更新授权。');
    },
  };
}

export function drawingActions(drawings: DrawingQueues, tokens: DrawTokens, events: AdminEvents) {
  return {
    'comfy-release': (body: unknown) => {
      const { mode } = z.strictObject({ mode: z.enum(['vram', 'all']) }).parse(body);
      if (!drawings.releaseMemory(mode)) throw new InputError('请确认 ComfyUI 已配置，且指定模型队列空闲。');
    },
    'draw-token-add': (body: unknown) => {
      const { token } = z.strictObject({ token: z.string().trim() }).parse(body);
      if (!drawToken.safeParse(token).success)
        throw new InputError('请使用 32 至 256 位随机 Token，至少包含 8 种字符，不含空白或重复片段。');
      if (!tokens.add(token)) throw new InputError('该 Token 已录入或已停用。');
      events.changed();
    },
    'draw-token-revoke': (body: unknown) => {
      const { id } = z.strictObject({ id: z.int().positive() }).parse(body);
      if (!tokens.revoke(id)) throw new InputError('该 Token 不存在或已停用。');
      events.changed();
    },
  };
}

export function profileActions(
  profiles: ProfileManager,
  access: ConversationAccess,
  models: Pick<ModelRouter, 'ready' | 'roleReady'>,
  events: AdminEvents,
) {
  function resolveProfile(input: unknown) {
    const { group, key } = profileKey.parse(input);
    const row = access.dialogues().find((d) => d.key === group && d.read);
    if (!row) throw new InputError('会话未启用读取。');
    return { id: row.groupId, key };
  }

  function profileDetail(input: unknown) {
    const { id, key } = resolveProfile(input);
    const result = profiles.detail(id, key);
    if (!result) throw new InputError('成员画像不存在。');
    return result;
  }

  function edit(input: unknown, remove: boolean) {
    const { group, key, revision, ref, text } = profileKey
      .extend({
        revision: z.int().nonnegative(),
        ref: z
          .string()
          .regex(/^C\d+$/)
          .optional(),
        text: factText.optional(),
      })
      .parse(input);
    const { id } = resolveProfile({ group, key });
    if (remove === !!ref || !profiles.edit(id, key, revision, ref, text))
      throw new InputError('版本已变化，请重新读取。');
    events.record('log', 'system', ref ? '已修订画像条目。' : '已删除该会话内的成员画像和增量。');
  }
  return {
    profileDetail,
    actions: {
      'profile-refresh': (body: unknown) => {
        const { id, key } = resolveProfile(body);
        if (!models.ready || !models.roleReady('memory')) throw new InputError('画像模型未就绪。');
        if (!profiles.manual(id, key)) throw new InputError('已是最新，没有待消费的发言。');
        events.record('log', 'system', '已申请单人画像刷新。');
      },
      'profile-edit': (body: unknown) => edit(body, false),
      'profile-delete': (body: unknown) => edit(body, true),
    },
  };
}

export function settingsActions(config:Config, configFile:string|undefined, tools:ToolSettings,
    interest:InterestSettings, events:AdminEvents) {
  return {
    'profile-limit': (body: unknown) => {
      saveProfileLimit(config, configFile, body);
      events.record('log', 'system', '已更新群内 @ 刷新上限，今日已用次数保留。');
    },
    'tool-settings': (body:unknown)=>{
      tools.save(body);
      events.record('log','system','工具策略和供应方已更新。');
    },
    'interest-settings': (body: unknown) => {
      interest.save(body);
      events.record('log', 'system', '已更新兴趣门控阈值，下一次门控判断生效。');
    },
    clear: (body: unknown) =>
      events.clear(z.strictObject({ channel: z.enum(['live', 'log']) }).parse(body).channel),
  };
}
