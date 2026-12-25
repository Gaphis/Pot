# 工具与供应方

在管理台的「会话与成员」中展开「模型工具与供应方」。保存后，新请求使用新设置。群级规则只能收紧权限。启用工具仍需满足会话读写权限、启动选项、模型能力及绘图授权。

## 本机配置

管理台将工具设置写入 `config/harness.json` 的 `tools` 字段。手动编辑文件后重启 Pot。以下示例省略了其余配置。

```json
{
  "tools": {
    "providers": {
      "reply_voice": "qwen3-tts",
      "draw": "pi",
      "web_research": "pi"
    },
    "disabled": [],
    "byGroup": { "qq:123:group:example": { "deny": ["draw"] } },
    "byModel": { "provider/model": { "allow": ["web_research", "reply_voice"] } }
  }
}
```

| 工具 | 可选供应方 | 设置 |
| --- | --- | --- |
| 语音 | `qwen3-tts`、`openai-compatible` | 两种适配器都只连接本机。兼容服务须支持 `POST /v1/audio/speech`，返回单声道 16 位 PCM WAV，最多 60 秒和 6 MiB。 |
| 绘图 | `pi`、`comfyui.模型名` | Pi 使用绘图角色。ComfyUI 使用 `config/comfyui.json` 中的模型，继续校验用户注册。默认参考尺寸为 1024×1024。 |
| 联网 | `pi`、`searxng` | 开启 `--qq-search`。Pi 跟随联网角色。SearXNG 读取 `config/search.local.json` 的 `searxng.port`，须支持 JSON 查询。两者共用抓取校验和联网角色总结。 |

`config/voice.local.json` 的旧版配置仍然生效。可以用 `profiles` 分别填写各家端口和音色。顶层字段只属于 `provider` 指定的协议，省略时属于 `qwen3-tts`。切换其他协议前必须为它填写独立的 `profiles` 项。示例中的语音默认关闭。

```json
{
  "enabled": false,
  "provider": "qwen3-tts",
  "port": 8091,
  "voice": "demo",
  "profiles": {
    "openai-compatible": { "port": 8092, "voice": "demo2", "model": "local-tts" }
  }
}
```

如果搜索供应方不可用，联网模型仍能读取并总结用户本轮给出的公开网址。此时必须给出原文中的 URL。排队期间若切换了搜索供应方，已确认的关键词查询会取消，避免把旧请求交给新服务。

管理台按本机已配置的端口、音色、绘图模型和 Pi 就绪状态列出供应方。服务的网络连通性在调用时确认。新安装默认不配置 SearXNG，可在 `search.local.json` 中设置 `{"searxng":{"port":8080}}`。

`byModel` 以当前主回复模型的 `provider/model` 为键，同时约束门控提示、宿主补查、记忆读取和绘图命令。注册表最多容纳 64 项，过滤权限和阶段后，每次发给模型的工具最多 16 项。超限时返回 `TOOL_LIMIT`。

## 新增工具或更换实现

1. 用 `createMainTools()` 保留内置工具，向返回的注册表添加定义。将注册表通过 `ControllerOptions.tools` 或 `HarnessPorts.tools` 注入。工具名和严格的 Zod 参数对象只声明一次。
2. 通过 `Providers<ToolHandler<参数类型>>` 注册同一契约的不同实现。将它传给定义的 `execute`，通过 `tools.providers.工具名` 选择。未显式选择时使用 `default`。供应方地址和凭据只能由宿主配置。
3. 使用宿主提供的会话和触发消息。检查 `signal` 和 `allowed()`，尤其是排队后及外部操作前。返回 `deliver` 投递消息，`feedback` 交给主模型生成一次纯文本，或 `defer` 先确认再后台执行。耗时操作放在 `run` 中。
4. 桥接只传声明和单个结构化调用。工具校验可以重试，执行不得重放。原图补查和记忆读取仅由宿主根据门控结果触发。模型输出的文本 JSON 不能执行工具。

跟进回复和定时任务可显式选择 `followUp` 或 `scheduled` 阶段。它们已经在后台运行，`defer` 会在当前任务中执行一次，不重复发回执。使用 `run` 收到的取消信号，超时从实际开跑时计算。返回 `feedback` 后只生成最终文字。

宿主收到取消信号或触发超时后会停止等待并忽略迟到的结果。适配器仍需将取消信号传给下游，避免外部操作继续运行。定时管理阶段 `schedule` 只开放与本人任务列表目的匹配的内置操作。发送前遇到短暂故障时，定时任务最多重试两次，每次间隔 60 秒。已发起工具或投递、已经临近下一周期的任务不会自动重发。

OneBot 收到已授权会话的撤回通知后，宿主会取消关联任务并清理相关模型上下文。群存档保留原文并显示「已撤回」。清空存档时仅删除本次查询截止序号以内的消息。清理后的消息另留七天的会话内哈希用于识别重放，不保存额外正文。

可参考 `src/tests/tools.test.mjs` 中的供应方切换、撤权和回执测试。
