# 模型桥插件

Pot 的模型接口在 [bridge-contract.ts](../shared/bridge-contract.ts)。一个插件 ID 对应一个独立运行实例。每次启动或重握手生成一份模型绑定，同名供应方和模型可以出现在不同桥上。

## 接入步骤

1. 新建 `plugin/bridge/<id>/index.ts`，默认导出 `BridgePlugin`。ID 使用小写字母、数字和连字符，目录名应与 ID 一致。
2. 实现 `create(context)`，返回 `ModelBridge`。已有 SDK 或 HTTP 客户端可直接实现接口。子进程可使用 [JsonlBridge](jsonl-bridge.ts) 或复用 [BridgeSupervisor](supervisor.ts) 自行转换消息。
3. 执行 `npm --prefix config run build`。构建程序只从源码生成可信插件目录。更新后重启机器人，在「模型设置 → 模型桥」启用插件并分配角色。未启用的插件不会创建子进程，模块顶层应避免副作用。
4. 使用 `node --test src/tests/bridge-registry.test.mjs` 核查双桥行为。测试使用临时 CLI，无需外部账号。完整 Pi 实现见 [Pi 插件](../../plugin/bridge/pi/index.ts)。

下面的示例假定 `worker/main.ts` 已按下节实现。程序位置固定在插件中，管理台只填写公开的模型名。

```ts
import { fileURLToPath } from 'node:url';
import { JsonlBridge } from '../../../bridge/jsonl-bridge.js';
import type { BridgePlugin } from '../../../shared/bridge-contract.js';

export default {
  id: 'example',
  label: 'Example CLI',
  fields: [{key:'model',label:'模型'}],
  environment: ['EXAMPLE_API_KEY'],
  create({environment,options}) {
    const file = fileURLToPath(new URL('./worker/main.js',import.meta.url));
    return new JsonlBridge({
      command: process.execPath,
      args: [file],
      env: {...environment,EXAMPLE_MODEL:options.model ?? 'default'},
    });
  },
} satisfies BridgePlugin;
```

## 协议和能力

- `selection()` 返回默认目标和可选的 `agents` 角色表。每个目标提供 `provider`、`model`、`reasoning`、`ready`、`images`、`search`。按实际支持情况声明 `tools`、`sessionCache`、`audioInput`、`imageGeneration` 等。纯文本桥应显式关闭工具和会话缓存。转写必须单独配置。
- `complete(request,target)` 接收统一的消息、工具定义、超时和取消信号，返回正文或一个结构化工具调用，以及实际用量。工具执行、权限复核和回复投递由 Pot 负责。关闭 CLI 自带的 Shell、文件操作和自动执行工具。
- `JsonlBridge` 默认处理文本和工具调用。每行一个 JSON 对象，按 `id` 关联。实现 `selection`、`models`、`complete` 和 `cancel`，日志写到 stderr。回复使用 `{id,result}` 或 `{id,error:{code,message}}`。文本结果示例为 `{"stopReason":"stop","text":"你好"}`，工具结果为 `{"stopReason":"toolUse","toolCall":{"name":"probe","arguments":{}}}`。取消请求的 `params.id` 指向原始调用，取消后仍须结束原请求。
- 非 JSONL 实现负责发出 `onHealth(false)` 和恢复后的 `onHealth(true,selection)`，以及通过 `close()` 回收资源。不要重放已经提交的请求。
- 插件是受信任的本地代码。使用 `context.environment` 传入声明过的环境变量。公开配置会显示在管理台，禁止放入密钥、令牌、任意启动命令和插件路径。厂商 SDK 应放在插件的 `worker/` 中，Lite 主机不打包这些工作进程。

## 角色与迁移

配置保存在 `config/bridges.local.json`。默认只启用 Pi。假设已安装示例桥，以下设置让门控和画像走 Example，主回复继续使用 Pi。

```json
{
  "enabled": ["pi", "example"],
  "roles": { "interest": "example", "memory": "example" },
  "options": { "example": { "model": "small" } }
}
```

插件升级后不再识别的字段或卸载后遗留的配置会单独保留。管理台只显示对应的插件 ID，可通过「清除遗留设置」确认删除。已启用的插件缺失时，受影响角色停止服务，其余桥可照常使用。重新安装插件或在管理台停用它后再保存配置。手动编辑磁盘文件后需要重启机器人再从管理台修改。

启动时逐桥校验 `options`。某个桥的设置格式错误时，原值保留在本机，管理台显示该桥的 ID 和错误状态。若该桥已启用，分配给它的角色暂停服务。可在管理台重新填写有效设置，或清除遗留设置后重启该桥。全局角色分配仍须通过校验。

开启连接重试时，首次握手遇到进程提前退出会先快速重试一次。持续退出或超时则转为后台恢复，等待时间逐次翻倍，最长 60 秒。无效握手需要手动排查。自动恢复不作废其他桥的设置草稿。

## 自定义 Pi 凭据

使用自定义模型服务时，在本机 `config/pi-environment.local.json` 中声明额外变量名，例如 `{"names":["MY_MODEL_API_KEY"]}`。启动 Pot 前在本机环境中设置对应值，在 Pi 配置中按变量名引用。该清单只供 Pi 使用。不要在管理台、插件选项或此文件中填写密钥值。


第一项是默认桥。未指定的关联角色按 [继承表](../shared/model-contract.ts) 选择桥，例如门控压缩跟随门控。每个桥在其模型目录内决定角色使用的具体模型。工具规则同时检查 `provider/model` 和 `bridge/provider/model`。接入代码应向 `permitted` 传入结构化模型目标（例如 `router.mainTarget`）。直接传入字符串时只精确匹配该键，以免把模型名中的斜线误判为桥名分隔符。管理台能单独重启指定桥，失败时保留原有绑定。某一角色不可用时不会把消息转投其他桥。

旧的 `--pi`、`POT_PI_BRIDGE` 和 Pi 配置继续有效。非管理台模式可以使用 `node bin/harness/cli.js --bridges` 显式启用本机配置。历史正文仍归会话管理，桥接会话 ID 会按模型身份重新分隔。
