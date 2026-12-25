import type { TransportContext } from './context.js';
import { z } from 'zod';
import { probeQQ, qqProxy, saveProxy } from '../../network/qq.js';
import { InputError } from './lifecycle.js';
import { gateLabel } from '../events.js';
import type { QQConnection } from './qq.js';
import type { OneBotConnection } from './onebot.js';

const enabledSchema = z.strictObject({ enabled: z.boolean() });

export function connectionActions(link: TransportContext, qq: QQConnection, onebot: OneBotConnection) {
  const { access, events, chat, state } = link;
  const requireLegacy = () => {
    if (access.managed) throw new InputError('请刷新页面，在每个会话中分别设置读取与回复。');
  };
  return {
    'qq-bind': () => qq.start(),
    'qq-connect': (body: unknown) => qq.start(body),
    'qq-resume': () => qq.restore(false),
    'qq-forget': () => qq.forget(),
    'qq-mode': (body: unknown) => {
      const { groupId, read, reply, cancel } = access.setMode(body);
      if (!read) chat.forget(groupId);
      else if (cancel) chat.cancelGroups((group) => group === groupId);
      chat.sync();
      events.record(
        'log',
        'system',
        '会话 ' +
          gateLabel(groupId) +
          ' · ' +
          (read ? (reply ? '允许读取与回复' : '只读，允许画像更新') : '已停止读取'),
      );
    },
    'qq-access': async (body: unknown) => {
      requireLegacy();
      await qq.replaceAccess(body);
      events.record('log', 'system', '官方机器人白名单已更新，当前仅接收。');
    },
    save: (body: unknown) => onebot.configure(body, false),
    connect: (body: unknown) => onebot.configure(body, true),
    disconnect: () => {
      if (access.official) qq.pauseAutoLogin();
      return link.disconnect();
    },
    network: (body: unknown) => {
      if (qq.busy || state.phase === 'retrying') throw new InputError('请断开 QQ 连接后再修改网络。');
      const { proxy } = z.strictObject({ proxy: z.string().max(512) }).parse(body);
      try {
        saveProxy(proxy);
      } catch {
        throw new InputError('请填写有效的 HTTP(S) 代理地址，不含密码、路径或查询参数。');
      }
      events.record('log', 'system', qqProxy === 'direct' ? 'QQ 已切换到直连。' : 'QQ 已切换到指定代理。');
    },
    probe: async () => {
      try {
        const status = await probeQQ();
        events.record('log', 'system', '腾讯网关可达，HTTP ' + status + '（未携带账号凭据）。');
      } catch {
        throw new InputError('无法访问腾讯网关，请检查 QQ 专用网络配置。');
      }
    },
    'gate-mode': (body: unknown) => {
      requireLegacy();
      const { enabled } = enabledSchema.parse(body);
      if (enabled && (!access.canMonitor() || state.phase !== 'online'))
        throw new InputError('需要已上线的官方机器人、已配置的模型和仅门控群。');
      access.setEnabled('monitoring', enabled);
      if (enabled) void access.checkScopes();
      else chat.cancelGroups((id) => access.gateOnly(id));
      events.record(
        'log',
        'system',
        enabled ? '已开启仅门控群测试，不生成或发送回复。' : '已暂停仅门控群测试。',
      );
    },
    'send-mode': (body: unknown) => {
      requireLegacy();
      const { enabled } = enabledSchema.parse(body);
      const prefs = access.official ? access.qq : onebot.prefs;
      if (
        enabled &&
        (!access.canSend() || state.phase !== 'online' || (!prefs.groups.length && !prefs.friends.length))
      )
        throw new InputError('需要授权发送、在线账号和白名单。');
      access.setEnabled('sending', enabled);
      chat.sync();
      if (!enabled) chat.cancelGroups((id) => !access.gateOnly(id));
      events.record(
        'log',
        'system',
        enabled
          ? access.privateOnly
            ? '仅开启官方机器人白名单私聊回复。'
            : '已开启自动回复。'
          : '已停止自动回复。',
      );
    },
  };
}
