# muse-qqbot

给 Muse 接入 QQ 官方机器人平台的适配器。传输层取自腾讯官方龙虾插件
[tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot)
v2.0.4（只留 QQ 通道），智能体换成 Muse，不用 OpenClaw。

## 原理

QQ → WebSocket → 常驻监听 → 写进本机 `messages.jsonl` → Muse 回复 →
适配器把回复发回 QQ。私聊直接回，群里 @ 才回。

## 准备

- Node.js 20 以上、npm
- 一个已实名 QQ 号，在 [QQ 开放平台](https://q.qq.com) 创建机器人，拿到 AppID
- 一台能常驻的服务器

## 安装

```bash
git clone https://github.com/salem-2007/muse-qqbot.git
cd muse-qqbot
npm install
node bin/qqbot.mjs doctor
```

## 扫码连接

```bash
node bin/qqbot.mjs login --persist --listen-seconds 60 --timeout-seconds 180
```

手机 QQ 扫屏幕上的二维码，只拿 AppID + AppSecret，不输密码。
扫码会轮换密钥，旧的当场作废。扫完验证：

```bash
node bin/qqbot.mjs me
```

显示 token 有效才算接通。

## 常驻在线

```bash
bash bin/watch.sh
```

看门狗每 1 分钟查一次进程，死了拉起；再配一个每 5 秒扫消息日志的
hook，有新消息就唤醒 Muse 回复。WebSocket 只许一个监听进程。

## 指令

| 指令 | 用途 |
| --- | --- |
| `/start` | 打招呼 |
| `/help` | 看指令表 |
| `/sid` | 查自己的 openid |
| `/search <关键词>` | Muse 联网搜网页 |

授权默认谁都不能用：陌生人发 `/sid` 拿 openid，owner 用
`/allow <openid>` 授权后才能聊；`/revoke` 取消，`/allowed` 查看名单。

常用命令：`send` 发文本，`send-file` 发图片/文件，`download` 下载收到的
图片（QQ 图片服务器首字节要 92 秒左右，收图慢是正常的），`summary-data`
看最近的消息。

后台资料在开放平台管理页改：昵称、头像、简介、隐私协议、高级设置里的
菜单与指令（`/start /help /sid /search`）。个人认证开不了好友/群聊公开
开关，只有管理员和体验成员能用。

## 隐私

- AppSecret 绝不写进聊天、文档、日志、截图；只扫码取密钥。
- 凭据只存 `.env`（权限 600），删 `.env` 即断开；`.env`、`state.json`、
  `messages.jsonl`、`downloads/`、`watch.log` 都已在 `.gitignore` 里。
- 平台白名单必须留空：出口 IP 会轮换，加固定 IP 会把机器人挡外面。
- 未授权的消息不回、不记正文；图片链接带 `rkey`，完整链接只留本机日志。
- 只收集回复要用的 openid、消息内容、附件。

## 排错

- 不回先看监听进程在不在，不在就 `bash bin/watch.sh`。
- `me` 报白名单错，先看白名单是不是空的。
- 报 401 或 `invalid appid or secret`，重新扫码，别用旧密钥硬试。
- 群回复不要带引用，会报 `msg_id` 无效。

详细说明见 [docs/CONNECTOR.md](docs/CONNECTOR.md)。

## 许可证

MIT。传输层思路来自 `tencent-connect/openclaw-qqbot`（MIT），代码为原创实现。
