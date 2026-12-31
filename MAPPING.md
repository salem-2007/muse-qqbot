# OpenClaw 到 Muse 映射表

## 范围

- 微信上游：`@tencent-weixin/openclaw-weixin@2.4.10`
- QQ 上游：`@tencent-connect/openclaw-qqbot@2.0.5`
- 本适配层只提供本地状态、任务和配置策略，**不启动协议客户端，不建立到微信或 QQ 的网络连接**。

## 宿主能力映射

| 上游 OpenClaw 依赖 | Muse 对应物 | 状态与边界 |
| --- | --- | --- |
| Gateway 进程 | Muse 的按需 CLI + Space 动作 | 无常驻进程；需要时调用 `muse_bot.py` |
| channel 插件注册 | 本地 `config.json` 中的 `channels` 记录 | 仅状态记录，没有宿主路由 |
| 扫码登录 | `login-entry weixin` 登记状态并生成本地入口页 | 不生成真实二维码、不轮询登录结果；需要未来安全接入界面 |
| QQ AppID/AppSecret 配置 | `login-entry qq` 登记状态并生成本地入口页 | 不收密钥、不验证、不连接 QQ 开放平台 |
| pairing / allowFrom / ownerAllowFrom | 尚未实现 | 没有等价物，明确缺失；不能声称已有准入控制 |
| 入站消息与长轮询/WebSocket | 本地任务记录 `task-create` / `task-list` | 仅人工或奶龙派发的本地任务，不是实时消息 |
| Webhook / 健康监视 / 自动重连 | 尚未实现 | 没有等价物；不启动网络客户端或常驻服务 |
| 会话隔离 / 引用上下文 / 引用缓存 | 尚未实现 | 没有等价物；不持久化聊天上下文 |
| 媒体收发、STT/TTS、大文件分片 | 尚未实现 | 没有等价物；禁止发送媒体 |
| cron / 定时提醒 | 本地任务状态 + 人工调度 | 无后台定时器；不会到点触发 |
| proactive / 主动消息 | `outbound.proactiveMessage` 策略位 | 默认关闭；即使打开也因无发送器而拦截 |
| 自动回复、问候、分享、评论 | `outbound` 对应策略位 | 默认全关；无发送实现 |
| slash commands / 审批 / 提问按钮 / 流式消息 | 尚未实现 | 没有等价物 |
| 日志 / 热更新 / 多账户 / 更新检查 | 本地事件日志、版本静态记录 | 不做热更新、多账户或宿主控制 |

## 外发拦截

`muse_bot.py send` 始终抛出 `PermissionError`。`outbound-set` 只修改策略意图，
开启需显式 `--confirm-user-request`，输出中固定 `sendingAvailable: false`。
当前没有任何代码路径能调用微信或 QQ 发送接口。

## 当前可验证能力

- 读取版本、上游映射、渠道状态和开关。
- 登记登录入口状态（不包含登录）。
- 创建、列出、完成任务；查看本地事件。
- 修改外发策略意图；测试发送拦截。
