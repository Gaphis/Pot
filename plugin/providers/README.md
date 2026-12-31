# 服务插件

[ServicePlugin](../../src/harness/service-plugin.ts) 定义服务接口。每个子目录的 `index.ts` 提供一个有固定 ID 的实现。换供应方时，主 Agent 仍使用相同的工具名和参数。权限、回执、任务取消、缓存和发送目标由宿主管理。

| 能力 | 可选实现 | 配置位置 |
| --- | --- | --- |
| 语音合成 | `qwen3-tts`、`openai-compatible` | `voice.local.json` 中独立的端口、模型和音色 |
| 绘图 | `chatgpt-image`、`comfyui.<模型名>` | Pi 绘图角色或 `comfyui.json` |
| 联网搜索 | `chatgpt-search`、`deepseek-search`、`searxng` | Pi 联网角色或 `search.local.json` |

在管理台「功能设置」的对应功能中指定工具供应方。绘图和搜索原有的 `pi` 选项会跟随 Pi 角色。选择具体 Pi 插件时，当前登录和模型必须支持它。模型切换后，已排队任务不会改用另一家服务。语音转写、图片理解和发送编码分别在[内容插件](../content/README.md)中配置。

## 后台任务供应方

`mcp` 实现通用任务接口，支持本机 stdio 和 Streamable HTTP。配置按任务类型绑定服务，只有对应的 TaskAgent 能看到工具目录。详见[后台任务与 MCP](../../src/harness/tasks/README.md)。

## 扩展供应方

1. 在 `plugin/providers/<名称>/index.ts` 默认导出实现，实现所需的 `voice`、`search` 或 `draw`。本机合成插件通过 `defaultPort` 和 `usesModel` 声明设置，调用宿主传入的受限请求函数。
2. 需要 Pi 认证的服务将网络协议放入子进程入口。绘图使用 `draw.ts`，搜索使用 `search.ts` 和不含凭据的 `profile.ts`。接口见 [provider-plugin.ts](../../src/bridge/provider-plugin.ts)。普通服务无需引入 Pi SDK。
3. 重新构建并完整重启以加载新源码。构建脚本从受信任的目录生成注册表。本机 JSON 只能引用已安装的 ID。

## 工具供应方

[ToolServices](../../src/shared/tool-services.ts) 定义受限输入与输出。插件通过 `ServicePlugin.capabilities` 提供实现，工具注册表根据 `tools.providers` 选择 ID。每项能力至多声明一个默认实现。主 Agent 的参数结构由工具定义统一校验。

| 工具 | 默认插件 | 插件职责 |
| --- | --- | --- |
| `group_recap` | `timeline` | 在可见发言中选取时间样本 |
| `forward_read` | `onebot-forward` | 解析本轮转发句柄对应的文字 |
| `verify_public` | `public-query` | 提取公开关键词 |
| `page_watch` | `page-watch` | 计算页面内容指纹 |
| `group_activity` | `group-activity` | 格式化活动和统计结果 |

平台消息的字段解释由接入桥负责。管理台控制创建权限，宿主负责会话范围、身份校验、持久化及投递。
