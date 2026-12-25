# Web Control 与机器人进程

`bin/admin/server.js` 是常驻管理进程。它只监听本机地址，负责管理页面、HTTP 校验、Pi 登录窗口和机器人进程的启动与恢复。管理端口由它持有。OneBot 反向连接通过入口检查后，由 IPC 将已连接的 TCP 套接字移交给机器人进程校验令牌。

`runtime/worker.js` 只接受父进程的 IPC。它通过 `bot.js` 组装 Controller、QQ、OneBot、Harness、定时任务和 Pi Bridge。配置修改沿用 Controller 的串行校验和写入流程。只有机器人进程打开会话库、画像库及消息存档。

## 启动和重启

在仓库根目录执行以下命令，原生 Windows 和 WSL 均可使用。按实际授权选择启动参数。

```sh
npm --prefix config run build
node bin/admin/server.js --pi --onebot-send --qq-images --qq-search
```

更新机器人代码时先构建，再点管理台的「重启机器人」，或在另一个终端运行 `node bin/admin/restart.js --port 8787`。WSL 也可运行 `./start.sh restart`。重启仅替换机器人进程，保留管理台进程和端口。更新管理服务自身代码时需要重新启动整个服务。

1. 管理台拒绝重复重启和新的运行时写操作。机器人暂停接单和新定时任务的认领，最多等 20 秒完成已有任务。期间符合存档条件的群消息仍可落库，不会排队补答。
2. 超时的工作会被取消。旧进程保存会话、成员和用量并关闭连接，管理台确认旧进程退出后才启动新实例。若旧进程持续无响应，管理台在 32 秒后强制终止，可能丢失尚未落盘的数据。
3. 新实例重新读取本机配置。已保存的 QQ 自动登录按原设置恢复，OneBot 未持久化的令牌和手动连接需要重新提供。定时任务在会话重新授权后继续调度。

## 运行状态

请求 `GET /api/health` 时带上管理头 `X-Pot: admin`。同一管理进程的 `runtime.controlId` 保持不变。只有机器人进程就绪后 `instanceId` 才更新。机器人进程就绪、模型可用和平台已连接是三个不同状态。

切换期间 `GET /api/state` 返回 `runtimeOnly` 和最近的进程事件。运行时请求不会转交给下一个实例重复执行。异常退出后自动重试，等待时间从 1 秒递增，最长 60 秒。修正配置后可以手动提前重试。
