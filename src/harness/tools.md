# 工具与供应方

在管理台的「会话与成员」中展开「模型工具与供应方」。保存后，新请求使用新设置。群级规则只能收紧权限。启用工具仍需满足会话读写权限、启动选项、模型能力及绘图授权。

## 本机配置

管理台只更新 `config/harness.json` 的 `tools` 字段。手动编辑文件后重启 Pot。以下示例省略了其余配置。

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

`config/voice.local.json` 的旧版配置仍然生效。可以用 `profiles` 分别填写各家端口和音色。未指定独立配置时沿用顶层字段。示例中的语音默认关闭。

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

## 新增工具或更换实现

1. 用 `createMainTools()` 保留内置工具，向返回的注册表添加定义。将注册表通过 `ControllerOptions.tools` 或 `HarnessPorts.tools` 注入。工具名和严格的 Zod 参数对象只声明一次。
2. 通过 `Providers<ToolHandler<参数类型>>` 注册同一契约的不同实现。将它传给定义的 `execute`，通过 `tools.providers.工具名` 选择。未显式选择时使用 `default`。供应方地址和凭据只能由宿主配置。
3. 使用宿主提供的会话和触发消息。检查 `signal` 和 `allowed()`，尤其是排队后及外部操作前。返回 `deliver` 投递消息，`feedback` 交给主模型生成一次纯文本，或 `defer` 先确认再后台执行。耗时操作放在 `run` 中。
4. 桥接只传声明和单个结构化调用。工具校验可以重试，执行不得重放。原图补查和记忆读取仅由宿主根据门控结果触发。模型输出的文本 JSON 不能执行工具。

可参考 `src/tests/tools.test.mjs` 中的供应方切换、撤权和回执测试。
