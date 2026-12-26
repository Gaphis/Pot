# Pot 的运行架构与故障边界

## 从哪里开始读

```mermaid
flowchart TD
    Shell["start.sh"] --> Host["Host · 保留终端与启动参数"]
    Host --> Control["Web Control · 本机端口"]
    Browser["浏览器 / restart 客户端"] --> Control
    Control --> Supervisor["BotSupervisor"]
    Supervisor --> Worker["Bot Worker · Controller"]
    Worker --> Access["ConversationAccess · 会话权限"]
    Worker --> Transport["QQ / OneBot"]
    Transport --> Ingress["MessageIngress"]
    Access --> Ingress
    Ingress --> Store["群存档 / 成员画像"]
    Ingress --> Chat["Harness · 每个连接一个实例"]
    Chat --> Gate["复读 / 门控 / 关联分析"]
    Gate --> Main["主回复 / ToolRegistry"]
    Main --> Background["后台任务 / 绘图队列"]
    Gate --> Models["ModelRouter / ModelExecutor"]
    Main --> Models
    Background --> Models
    Models --> Pi["Pi Bridge · JSONL"]
    Main --> Output["投递前校验 / 可选出站检查"]
    Background --> Output
    Output --> Transport
```

[进程装配](admin/runtime/bot.ts)负责创建和关闭资源。[聊天装配](harness/harness.ts)按功能组合处理器，适配器通过 `HarnessPorts` 提供能力。协议数据结构放在 `shared/`，厂商接入放在 `bridge/` 和 `plugin/`。新增工具从[工具指南](harness/tools.md)和 `harness/main-tools.ts` 入手。

## 一条消息的处理顺序

1. `MessageIngress` 校验会话、去重并识别外层命令。授权命令先消费参数。普通发言及转发文本进入聊天链路前要过滤可识别的凭据。群存档使用自己的存储副本。
2. `MessageBatches` 按群维护普通窗口和直达补充窗口。复读依据接收顺序判断。复读投递失败不会重发，也不影响同批其他发言。前台等待上限为 32，普通群聊和直达收件为每群保留最多 16 个等待位置，已有可合并批次可继续收消息。识图、关联分析、后台工具各有队列，慢任务不占用其他群的全部回复能力。
3. `InterestGate` 聚焦发言与证据。延迟 @ 保留原轮次视图。后续检索使用同一视图，避免拿新消息回答旧问题。
4. `ToolRegistry.bind` 只做白名单与参数校验，允许模型在格式错误时重试。`invoke` 在重试边界外执行一次，后台任务从实际开跑时计算超时。发送前再次检查权限。投递结果不明时不自动重发。
5. 真实回执进入对话历史。模型看到图片描述和必要的局部引用，文件、下载地址和数据库连接由宿主管理。

## 需要隔离的状态

| 状态 | 归属和有效期 | 故障时的行为 |
| --- | --- | --- |
| 管理端口与机器人实例 | Host 保留启动参数，Web Control 持有端口，Worker 持有会话和数据库 | 优先只替换 Worker。控制代码变化时按[启动说明](admin/runtime/README.md)处理，停止信号不能启动替代进程 |
| 模型选择与暂停信息 | 每次 Pi 握手生成一份 [ModelBindings](harness/models/bindings.ts) | 旧调用可以结束并计费，不能暂停新连接或在旧连接重试。排队工具执行前复核模型与能力 |
| 上下文与路由 | 会话、角色及必要时成员分别隔离 | 重连不清空独立的上下文 ID。模型选择、会话 ID、前缀是否命中是三个独立指标 |
| JSONL 请求 | 一个进程内按请求 ID 配对，单帧上限 4 MiB | 超长行丢弃到换行。能识别 ID 时只失败相应请求，进度通知和取消回执不结束读取循环 |
| 共享图片加载 | 同一消息的识图任务可供多个调用方等待 | 单个等待者取消即可离开。显式补查遇到失败可共享一次重试 |
| 成员画像 | 每群 `state.sqlite`，Markdown 由已发布状态生成 | 撤回在同一事务里清事件正文、证据、草稿及旧版本。单条坏记录保留原件并从调度索引隔离 |
| 群画像 | 每群 `messages.sqlite` 的已提交位置、扫描进度与 `group.md` | 按序每页最多扫描 64 条。每批至多 32 条合格发言。连续单人或纯复读时只保留至多 31 个位置，重新读取时再过滤撤回和过期内容 |

## 模型连接失败时

[Pi 适配器](bridge/provider-error.ts)根据 HTTP 状态、连接阶段、流事件及已报告用量分类。JSONL 仅带受控错误码、HTTP 状态和重试信息。管理台的连接页展示暂停原因和可重试时间，最近调用与运行日志展示失败阶段和每次尝试。持久化用量文件只记录聚合统计，包括重试总量、重试非缓存输入和分段前缀对比计数。失败原因只保留当前进程内的白名单分类。

| 场景 | 处理 |
| --- | --- |
| 明确建立连接前失败、桥接队列繁忙、没有输出或用量的临时服务错误或限流 | 按[推理重试规则](harness/models/failures.ts)退避，默认最多额外尝试两次。保留同一请求内容和会话，重试前检查取消、权限与模型绑定 |
| 服务端指定等待时间 | 尊重 `Retry-After`。超过 5 秒时结束当前轮，主回复或门控的供应方进入冷却，等待后续新请求 |
| 超时、已收到流事件、请求是否已经执行不明 | 不重放本次推理。已经调用工具或进入发送阶段的请求不从头执行 |
| 未登录或认证失效、余额不足 | 暂停该供应方，分别在 60 秒和 5 分钟后重新允许请求。冷却结束不代表账号已修复。Pi 重新握手时重新核对可用性 |
| 门控输出不符合约定 | `gateOutputRetries` 默认 3。管理台「兴趣门控 → 全局默认」可设 0 到 3，保存后下一轮生效。首次请求不计入重试次数。校验失败时仅提供固定的纠错说明，不回传错误原文 |
| 其他模型输出不符合约定 | 支持纠错的模型使用 `outputRetries`，默认 1。连接重试另计，工具执行和消息投递不会重复 |

`config/harness.json` 中的 `connectionRetries` 可设 0 到 3，默认 2。设为 0 可关闭连接重试。托管联网搜索、出站检查、@ 关联抽取不使用通用连接重试。绘图生成和消息投递有单独的失败处理。

管理台启动的机器人在已授权的私聊、真实 @ 和门控已确认的明确请求中，遇到模型不可用会尝试发一条简短提示。真实 @ 或私聊的门控格式纠错耗尽时也会简短提示。两类提示合计每个会话每分钟最多一次。门控本身不可用时无法识别未 @ 的普通群消息是否为请求，因此默认安静。已发回执的后台任务使用自己的最终消息。

## 取舍和剩余风险

- 群存档和成员画像有不同的留存与删除语义。保留两个 SQLite 文件，避免直接迁移线上数据。两个库之间没有跨库原子性。后续若要合库，应先量测写入延迟，并为旧库准备可校验、可回退的迁移流程。
- 群画像在至少两位成员提供不同发言后攒批。通常积累 12 条合格发言或最早样本已等 2 小时才提炼，积压分页可提前处理。失败的模型调用不会推进已提交位置。已经被旧版本跳过的历史消息不会自动回放，避免启动时重复推理和重复写入结论。
- 凭据过滤依赖可识别的格式，无法识别所有自然语言秘密。对旧记录的读取保护不会批量改写历史数据库或备份。
- 只有协议实际报告的撤回才可触发清理。未收到平台事件时无法可靠识别撤回。OneBot 在无关旧发言撤回时，只允许仍在门控或首次主回复推理中的任务重读干净上下文一次。原提问及其引用被撤回时停止，不重放工具或投递。

## 定向回归

源码变更后先在隔离副本构建，只选择受影响的测试。不要在运行中的机器人目录覆盖 `bin/` 来做验证。

| 变更 | 关键文件，均位于 `src/tests/` |
| --- | --- |
| 进程、重启、连接 | `admin.test.mjs` 的 Host 和重启用例、`onebot-lifecycle.test.mjs`、`reconnect.test.mjs` |
| 模型、协议 | `agent-models.test.mjs`、`bounded-jsonl.test.mjs`、`pi-recovery.test.mjs`、`bridge.test.mjs` |
| 聊天、工具、图像 | `composition.test.mjs`、`tools.test.mjs`、`reply-preferences.test.mjs` |
| 存档、画像、隐私 | `group-memory.test.mjs`、`group-archive.test.mjs`、`profiles.test.mjs`、`super-gate.test.mjs` |
