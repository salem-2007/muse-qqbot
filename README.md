# muse-qqbot — 微信 / QQ 双适配器 for Muse

把腾讯官方 OpenClaw 通道插件适配到 Muse 本地层：不用 OpenClaw，微信和 QQ 两个渠道都能收发消息、图片、语音，带上下文、引用回复、主动消息、跨渠道分享和定时提醒。

上游（MIT）：微信 `@tencent-weixin/openclaw-weixin` 2.4.10、QQ `@tencent-connect/openclaw-qqbot` 2.0.5。协议实现对照上游源码，适配层为本仓库代码。

## 功能

| 能力 | 微信 | QQ |
|---|---|---|
| 文字收发 | ✅ | ✅ |
| 图片收发 | ✅（CDN 解密/加密） | ✅（富媒体上传） |
| 语音接收转写 | ✅ | ✅ |
| 语音发送 | ✅（SILK） | ✅ |
| 文件/视频接收 | ✅ | ✅ |
| 会话上下文 | ✅ 按发送者维护 | ✅ |
| 引用回复 | ✅ 自动判断（最新不引用、指定旧消息才引用） | ✅ |
| 主动消息 | ✅ 开关门控+限流 | ✅ |
| 跨渠道分享 | ✅ 微信↔QQ 文本/图片互转 | ✅ |
| 定时提醒 | ✅ 到点主动推送 | ✅ |
| 自动回复 | ✅ 开关门控 | ✅ |

外发功能全部开关门控，默认关闭：`share` / `greeting` / `autoReply` / `proactiveMessage` / `comment`，见 `config.json`。

## 安装

要求 Node.js 22.15+、Python 3。

```bash
git clone https://github.com/salem-2007/muse-qqbot.git
cd muse-qqbot
./install.sh
```

## 登录

微信（个人号扫码，私聊）：

```bash
bin/weixin weixin-login   # 生成二维码图片，手机微信扫码确认
bin/weixin weixin-status
```

QQ（官方机器人，扫码绑定或 AppID/AppSecret）：

```bash
bin/qq qq-status
```

凭证只存本地 `data/channels/`（0600），不进仓库、不打印。

## 使用

```bash
bin/muse status                 # 双渠道状态与开关
bin/muse channel weixin weixin-monitor   # 微信常驻监听，消息落盘 data/channels/
bin/muse channel qq qq-monitor           # QQ 常驻监听
bin/muse remind add --help      # 定时提醒
bin/muse share --help           # 跨渠道分享
npm test && python3 -m unittest  # 测试（mock，不连真实平台）
```

收到的消息落盘 `data/channels/{weixin,qq}-messages.jsonl`，图片/语音存 `data/channels/media/`。配合 Muse 的自定义连接器与消息桥 hooks，可实现新消息唤醒 agent、自动回复。

## 安全

- 凭证 0600 本地存储，日志不含凭证与发送者 ID
- 发送需开关开启 + 显式确认双重门控，主动消息限流防刷屏
- 附件下载只允许 HTTPS

## License

MIT。上游腾讯插件同为 MIT，见 `adapters/*/UPSTREAM-LICENSE`。
