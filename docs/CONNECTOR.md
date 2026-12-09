# QQ Bot (Muse adapter, adapted from the official lobster plugin)

- muse-qqbot connects Muse to QQ through the official QQ Bot Open
  Platform. It is the Muse adaptation of the official lobster
  (OpenClaw "小龙虾") plugin — see "Adapted from" below. The agent
  loop is Muse, not OpenClaw: inbound QQ messages are written to
  `messages.jsonl` and Muse replies with the `send` command.

- Helpers live in `./bin/`.
  `qqbot.mjs` is a Node ESM CLI on `@tencent-connect/qqbot-nodejs`
  1.0.6 (already installed in `node_modules/`). It verifies the bot
  (`me`), checks health (`doctor`), connects by official QR scan
  (`login`, via `@tencent-connect/qqbot-connector` 1.2.0 — the same
  SDK the lobster plugin uses), listens on the WebSocket gateway
  (`listen`), sends text and files, and manages the allowed openid
  list. There is no OpenClaw gateway, no OpenClaw config, and no
  OpenClaw agent loop anywhere in this adapter.

- The QR code for `login` is saved as `qr.png` in this directory
  (rendered from the connect URL the connector returns; a data-URL
  QR is decoded instead). Show that file to the user — do not paste
  its URL as text and do not store the credentials it yields.

- State lives in `./state.json`.
  It holds `allowed_openids`, `owner_openid`, `group_policy`,
  `group_allow_from` and `require_mention`. It holds no credential.
  Messages are logged to `messages.jsonl` in the same directory
  (created on the first listen).

## Adapted from

Source: [tencent-connect/openclaw-qqbot](https://github.com/tencent-connect/openclaw-qqbot),
v2.0.4, MIT (Copyright (c) 2026 sliverp, Copyright (c) 2026 Tencent
Connect) — the QQ Bot Channel Plugin for OpenClaw, i.e. the plugin
QQ's official lobster entry installs with
`openclaw plugins install @sliverp/qqbot@latest`. Cloned shallowly
to `/tmp/openclaw-qqbot` (read-only) and mapped; no code was copied
wholesale into this adapter.

Architecture map of the source (file -> role):

| Source file | Role | Muse adaptation |
|---|---|---|
| `index.ts`, `openclaw.plugin.json` | Plugin registration, `registerChannel` | Dropped — no OpenClaw plugin host |
| `src/channel.ts` | Thin `ChannelPlugin` shell: config resolvers, outbound `sendText`/`sendMedia`, chunker (5000), gateway start/stop, approval stubs | Kept as the CLI surface: `send`, `send-file`, `listen`, `doctor`; chunk limit 5000 kept |
| `src/config.ts` | `resolveQQBotAccount`, group policy (`open`/`allowlist`/`disabled`, default `open`), `requireMention` default true, history limit 20, token `"appId:clientSecret"` split | Kept: same group-policy names and defaults, same `require_mention` default, same token split (env only) |
| `src/gateway/qqbot-gateway.ts` | `QQBotGateway` wrapping the SDK `QQBot`: `baseUrl` default `https://api.sgroup.qq.com`, token base `https://bots.qq.com`, session persistence, `sendText`/`sendMedia`/`sendVoice`/`sendVideo`/`sendFile`, `openStream`, `sendTyping`, ref-index wrapping | Kept in concept: same base URLs, same send methods via the SDK directly; session persistence, ref-index store and `openStream` dropped (no OpenClaw session to persist) |
| `src/gateway/event-handlers.ts` | `bot.on('message')` -> `dispatchToOpenClaw`; `bot.on('interaction')` -> config query/update + approval buttons | Kept in shape: `bot.on('message')` -> log to `messages.jsonl` + surface to Muse; interaction only acknowledged and logged, approval buttons ignored (see below) |
| `src/gateway/middleware-setup.ts` | 14-layer chain: errorHandler, messageFilter, policyInjector, historyBuffer, dynamicAccessControl, mentionGate, contentSanitizer, rateLimiter, slashCommand, concurrencyGuard, typingIndicator, quoteRef, attachmentProcessor, envelopeFormatter | Kept (subset): errorHandler, messageFilter, accessPolicy, mentionGate, contentSanitizer, rateLimiter, typingIndicator. Dropped: policyInjector/dynamicAccessControl (replaced by SDK `accessPolicy` + a live allowlist re-check in the handler), historyBuffer, concurrencyGuard, quoteRef, attachmentProcessor (STT), envelopeFormatter — all of those build OpenClaw's agent prompt |
| `src/dispatch/dispatch.ts`, `envelope-builder.ts`, `body-assembler.ts`, `ctx-builder.ts` | Inbound -> OpenClaw agent: envelope, agent body assembly, `sessionKey` `qqbot:{account}:{sender}`, `dispatchReply`/`inboundRun`, streaming controller, deliver debouncer | Dropped — this is the OpenClaw coupling point. Muse replaces it: the adapter writes the envelope to `messages.jsonl` and Muse is the agent |
| `src/outbound/target.ts` | `qqbot:c2c:<openid>` / `qqbot:group:<id>` -> SDK `ReplyTarget { scope, targetId }` | Kept (re-implemented): same target grammar |
| `src/outbound/outbound-service.ts`, `media-send.ts`, `deliver-pipeline.ts`, `streaming-controller.ts` | Send registry, passive-reply limiter, media path safety + kind inference, deliver pipeline, C2C streaming | Kept in part: `send`/`send-file` via the SDK; passive-reply limiter, chunked-upload routing and streaming not ported (single `send` call per chunk; C2C streaming is untested and not exposed) |
| `src/features/approval-handler.ts`, `approval-utils.ts` | OpenClaw exec/plugin approval via inline keyboard `approve:<id>:allow-once|allow-always|deny`, operator must be in `allowFrom` | Dropped: Muse approvals happen in Muse chat, not via QQ buttons. A tap is acknowledged, logged and surfaced as `approval_button_ignored` |
| `src/commands/*` | `/bot-ping`, `/bot-version`, `/bot-help`, `/bot-me`, `/bot-upgrade`, `/bot-logs`, `/bot-streaming`, `/bot-clear-storage`, `/bot-approve`, `/bot-group-always`, `/bot-pairing` | Dropped except the ideas behind `/bot-ping`/`/bot-version` (covered by `doctor`/`me`) and `/bot-group-always` (covered by `require_mention` in state). `/bot-upgrade`, `/bot-logs`, `/bot-clear-storage`, `/bot-pairing` need an OpenClaw host and are not ported |
| `src/adapter/*`, `src/runtime.ts`, `src/setup/*` | OpenClaw version adapters, runtime contract, QR login via `@tencent-connect/qqbot-connector`, setup wizard | Dropped — OpenClaw-only |
| `src/tools/platform.ts`, `remind.ts`, `skills/*` | OpenClaw tools `qqbot_platform_api`, `qqbot_remind`, cron/proactive push | Dropped — OpenClaw-only. Proactive push in Muse is a `send` call |
| `src/middleware/access-control.ts`, `policy-injector.ts` | c2c default `allowlist`, group default `open`, `allowFrom`/`groupAllowFrom`, pairing mode | Kept as policy: c2c allowlist, group policy `open`/`allowlist`/`disabled`. Pairing mode dropped — use `/allow` instead |

## Connect

- **Recommended: official QR connect.** This is the same flow the
  lobster plugin uses (`src/setup/login.ts` /
  `src/setup/finalize.ts` in `tencent-connect/openclaw-qqbot`
  v2.0.4): `startQrConnect` from
  `@tencent-connect/qqbot-connector` 1.2.0, with
  `onQrDisplayed` / `onSuccess` / `onFailure` callbacks.

```text
node ./bin/qqbot.mjs login [--listen-seconds N] [--timeout-seconds 180] [--persist]
```

  - The QR code is printed to the console (ASCII) and saved as
    `qr.png` in this directory. Show the image to the user and ask
    them to scan it with mobile QQ. Default wait is 180 seconds;
    the QR refreshes itself if it expires before then. If the same
    `qr.png` path is sent twice in chat, the client may show the
    cached first image — copy it to a fresh filename (e.g.
    `qr-<time>.png`) before sending a regenerated QR.
  - On a successful scan the connector returns AppID, AppSecret
    and the scanning user's openid. They are held **in memory only
    for that process** unless `--persist` is given: the adapter
    immediately runs the `me` check (token + `GET /gateway`) with
    them, and — like lobster's finalize — adds the scanning user's
    openid as owner / first allowed openid in `state.json`. The
    AppSecret is never printed and never written to `state.json`,
    `messages.jsonl`, `qr.png` or any other file. Only the AppID
    is reported.
  - `--persist` (user-approved 2026-12-08, "store the credentials
    on this machine so the bot stays online") writes the
    QR-obtained AppID/AppSecret to `.env` in this directory
    (chmod 600, see Credentials). Without it, the secret is gone
    when the process exits and the next run needs a fresh scan.
    Note: a QR scan appears to rotate the secret — the AppSecret
    the user pasted in chat before the 2026-12-08 scan became
    invalid afterwards (`code 100016 invalid appid or secret`),
    so never reuse a pre-scan secret; only the one the latest
    scan returned (or the `.env` it wrote) is valid.
  - With `--listen-seconds N`, the same process keeps listening
    for N seconds after a successful login, using the in-memory
    credentials — so the secret never needs to be persisted or
    re-entered. Without it, the command exits after the `me`
    check.
  - If the scan times out, the command fails cleanly with
    `login timed out after Ns: QR was not scanned`.

- **IP whitelist — current state (verified 2026-12-08).** The
  platform whitelist is EMPTY, and per the official docs an empty
  whitelist means all source IPs are allowed — that is why the
  `me` check passed on this VM after the whitelist was emptied,
  despite its rotating egress IP. Do NOT re-add any IP: the egress
  IP rotates per connection (e.g. 104.29.197.209, then
  104.29.197.139, then 87.81.232.57), so a single-IP whitelist
  will not hold here and `me` would fail again with
  `接口访问源IP不在白名单`. If that error returns, check the
  whitelist is still empty first.

- **Alternative: environment variables.** Create the bot through
  the lobster entry (the same entry the official plugin uses):
  https://q.qq.com/qqbot/openclaw/login.html
  — scan with mobile QQ, click "创建机器人". One QQ account can
  create up to 5 bots. The bot will message you
  "Hello，我已被你创建成功，等你进一步开发部署我的'灵魂’。"
  — the "soul" here is Muse, not OpenClaw, so do NOT run the
  OpenClaw binding commands (`openclaw plugins install ...` /
  `openclaw channels add ...`); those would hand the bot to OpenClaw.

- Take the AppID and AppSecret from the platform page. AppSecret is
  shown once — copy it immediately. Set them as environment variables
  for the shell that runs the adapter (never in a file, never in chat):

```text
export QQBOT_APP_ID=<AppID>
export QQBOT_APP_SECRET=<AppSecret>
```

  The lobster binding form `"AppID:AppSecret"` is also accepted as a
  single `QQBOT_TOKEN` env var; it is split in memory and never
  written anywhere.

- Before the first change in a conversation, prove access with a
  harmless read. The SDK has no `getMe`, so `me` fetches an access
  token and calls `GET /gateway` instead — it proves the credentials
  work and the gateway answers, but it cannot return a bot profile.

```text
node ./bin/qqbot.mjs me
```

## Credentials

- Credentials live in the environment of the shell running the
  adapter, in `.env` (see below), or — when obtained by `login`
  without `--persist` — only in that process's memory. They are
  never written to `state.json`, `messages.jsonl`, `qr.png`, a doc,
  a helper, a command argument or a log, and never printed — error
  strings are scrubbed for them. The access token itself is held
  by the SDK's `TokenManager` (cached, auto-refreshed) and is never
  printed either; `me` reports only its status and expiry.

- **Persistent credentials (`.env`).** `login --persist` writes
  `QQBOT_APP_ID=...` / `QQBOT_APP_SECRET=...` to `.env` in this
  directory, chmod 600. `me`, `send`, `send-file` and `listen`
  auto-load it (only when the same variables are not already set
  in the environment — env always wins). `.env` is listed in this
  directory's `.gitignore` and must never be committed, copied
  elsewhere, or pasted into chat. `doctor` reports
  `persisted_credentials.exists` (boolean only, never a value).
  Rotate the secret by re-running `login --persist` (fresh QR
  scan) and restarting the listen loop; delete `.env` to stop the
  bot from being able to reconnect at all.

- API base default is `https://api.sgroup.qq.com` (the same default
  the lobster plugin's gateway uses), token base
  `https://bots.qq.com`. Override with `QQBOT_BASE_URL` /
  `QQBOT_TOKEN_BASE_URL` if needed. Discrepancy, unresolved: the
  official docs list `https://api.bot.qq.com` as the unified domain,
  while both the SDK (1.0.6) and the lobster plugin default to
  `api.sgroup.qq.com`. `api.sgroup.qq.com` was verified live on
  2026-12-08 (`me` + gateway); `api.bot.qq.com` has not been
  tried live.

- On a 401/403, check the credentials first: wrong AppSecret, or an
  AppSecret that was rotated on the platform. On a gateway 4914/4915
  close (offline / banned), stop and fix it on the platform — the
  adapter will not retry forever into a ban.

## Doctor

- `doctor` checks Node, the SDK version, credential presence
  (boolean only), state readability and the messages log. Exit code
  is 0 only when every check passes. `messages_log` is false until
  the first `listen` creates `messages.jsonl` — that is expected.

```text
node ./bin/qqbot.mjs doctor
```

## Listen for new messages

- `listen` starts the bot on the WebSocket gateway (default
  transport; the lobster plugin's webhook mode is not exposed) with
  the adapted middleware chain, and runs in the foreground. It prints
  one JSON line per inbound message and a final summary. `--seconds N`
  stops after N seconds; without it, it runs until Ctrl-C.

```text
node ./bin/qqbot.mjs listen --seconds 60
```

- Every inbound message is appended to `messages.jsonl` with `ts`,
  `message_id`, `kind`, `scope` (`c2c`/`group`), `target`
  (`qqbot:c2c:<openid>` / `qqbot:group:<id>`), `group_openid`,
  `user_openid`, `from_openid`, `from_name`, `was_mentioned`,
  `text` and an `attachments` summary (`content_type`, `url`,
  `filename`, `voice_wav_url`, `asr_refer_text`). Inbound media is
  downloaded immediately on arrival — see "Inbound media download"
  below. The full attachment URL (with rkey) is stored in
  `messages.jsonl` because the `download` command needs it; it is
  never printed to the console / `watch.log` — console copies of a
  message show the URL truncated with `rkey=[redacted]`.

- Group messages that do not @ the bot are skipped when
  `require_mention` is true (the lobster default) and are not passed
  to Muse. C2C messages are always passed, subject to the allowlist.

- `/search` is a Muse-side web search, not an OpenClaw command.
  `listen` surfaces it as `{"action": "search_web", "query": ...}`
  (or `search_usage` for a bare `/search`); Muse runs
  `browser.search` and answers with `send`. No web search API is
  called from the adapter.

- `/sid`, `/allow`, `/revoke`, `/allowed`, `/start`, `/help` are
  handled inside `listen` (see Authorization). Their text is never
  passed on as a normal message.

- Interaction (button tap) events are acknowledged and logged only.
  A tap on an approval button is surfaced as
  `approval_button_ignored` — Muse approvals happen in Muse chat.

## Inbound media download

- **Flow.** When `listen` receives an allowed message with
  attachments (image / file / voice), it starts downloading each
  attachment **immediately, in that handler, while the rkey is
  still fresh** — not minutes later in a hook worker (that is how
  the 2026-12-08 timeout happened: the hook worker's ad-hoc curl
  ran on a stale URL with a 20s limit and failed twice, exit 28).
  The log line is written first (attachments marked
  `download_status: "pending"`), the download runs in the
  background so a hanging host cannot stall replies, and the same
  line in `messages.jsonl` is then patched in place with
  `local_path` / `download_bytes` / `download_elapsed_ms` /
  `download_attempts` on success, or `download_error` /
  `download_status: "failed"` on failure. A console event
  `{"event":"attachment_download", ...}` is emitted per
  attachment, with the URL truncated.
- **Downloader policy.** Node `fetch`, 120s timeout per attempt,
  3 attempts with 1s / 2s backoff, headers `User-Agent:
  Muse-QQBot/1.0 ...` and `Accept: image/*,*/*`, max 100 MB per
  attachment. Files land in `downloads/` as
  `<sanitized message_id>_<filename>` (message_id and filename
  are sanitised to `[A-Za-z0-9._-]`; a missing filename falls back
  to `attachment_<index>` + an extension from `content_type`).
- **Re-download.** `download` re-runs the same downloader for
  any logged message:

```text
node ./bin/qqbot.mjs download --message-id <message_id> [--index 0]
```

  Exit 0 with `local_path` / `bytes` / `elapsed_ms` on success,
  exit 1 with a clean JSON error on failure. No credentials are
  needed (it is a plain HTTPS fetch of the logged URL). The
  `qq-new-message` hook worker is instructed to use this command
  first for image messages — never ad-hoc curl — and, if it
  still fails, to reply honestly that the image could not be
  downloaded from this server and never claim to have seen it.
- **Known limitation, corrected by the 2026-12-08 speed
  benchmark.** `multimedia.nt.qq.com.cn` does respond from
  this VM's egress — but only after ~92s before the first byte.
  Earlier 15s/20s curl attempts timed out at HTTP 000, 0 bytes,
  which looked like a silent drop; with a 120s timeout the same
  URL returns 200 and the full 219,840-byte image. Benchmark on
  the live line-7 image URL (all run in parallel, same URL):

  | method | TTFB | total | bytes | result |
  |---|---|---|---|---|
  | Node fetch (as now) | 91,915 ms | 92,591 ms | 219,840 | 200 |
  | curl --http1.1 | 91,773 ms | 92,500 ms | 219,840 | 200 |
  | curl Range bytes=0-1023 | 91,831 ms | 91,831 ms | 1,024 | 206 |
  | Node fetch, spec=1 | 91,891 ms | 91,891 ms | 68 | 400 |
  | Node fetch, spec=100 | 91,879 ms | 91,881 ms | 68 | 400 |
  | Node fetch + Referer / Accept-Encoding / keep-alive | 91,886 ms | 92,593 ms | 219,840 | 200 |
  | curl --noproxy `*` (bypass egress proxy) | — | >130,000 ms | 0 | fail, no connect |

  Conclusion: **no method is faster from this VM.** TTFB is
  ~92s for every method — it is a server-side first-byte delay,
  not protocol, headers, Range, or thumbnail size (spec=1/100
  are invalid and return 400 anyway). Racing methods in parallel
  would not help either; the first success would still arrive
  at ~92s. So the downloader keeps 120s timeout / 3 attempts
  and immediate background start, and does **not** race. The
  only honest speed-up left is a different egress: a China
  fixed-IP host / proxy (e.g. the user's Sanfengyun server)
  would likely answer much faster, but that is a bigger change
  and is **not** set up without the user approving it. Do not
  "fix" the slowness by shortening the timeout or retrying in
  a loop — a timeout under ~92s guarantees failure.
- **How to test.** Send a fresh image in QQ (a new message, so
  the rkey is fresh), then check `downloads/` for the file and
  the logged line's `attachments[0].local_path`. Do not test
  with the old line-3 URL from 2026-12-08 — that rkey is stale
  and the host hangs, so it proves nothing about this fix.

## Stay online (persistent)

Same pattern as the Telegram adapter (resident watch loop + hook +
watchdog cron), so the bot stays reachable and Muse replies instead
of an auto-responder. Nothing here answers without Muse.

- **Start the resident listen loop** (only after `login --persist`
  has written `.env`):

```text
bash ./bin/watch.sh
```

  It starts `listen` with no `--seconds` (runs until stopped) via
  `setsid nohup ... & disown`, so it survives the session that
  started it. PID in `watch.pid`, output in `watch.log`
  (`{"event":"ready",...}` means it is up). It refuses to start
  without `.env`. Stop it with `kill "$(cat watch.pid)"`.
  Never run a second `listen` alongside it — QQ gives the
  WebSocket connection to one process only.

- **Reply hook `qq-new-message`** (polls every 5s, script
  `~/hooks/scripts/qq-new-message.sh`): reads `messages.jsonl`,
  wakes a worker in the QQ side chat when a line beyond the
  watermark (`~/hooks/state/qq-new-message-watermark`) needs a
  reply. The worker replies via `send` (credentials auto-loaded
  from `.env`), then advances the watermark and removes the lock
  (`~/hooks/state/qq-new-message.lock`). Auth commands and blocked
  senders are already handled inside `listen` and never wake it.
  The hook stays silent until `.env` exists.

- **Watchdog cron `qqbot-watchdog`** (every 5m): if the listen
  process is dead it restarts it with `watch.sh` and waits 20s
  for `{"event":"ready",...}` in `watch.log`. It does nothing
  while `.env` is missing, and only reports when it restarted the
  loop or could not start it. If `watch.log` exceeds 5MB, truncate
  it with `truncate -s 0` (do not delete the file).

- **Rotate / stop:** re-run `login --persist` for a fresh secret,
  then restart the loop (`kill "$(cat watch.pid)"` +
  `bash bin/watch.sh`). To stop the bot entirely, kill the loop
  and delete `.env` (also disable `qqbot-watchdog` and the
  `qq-new-message` hook if the bot is not coming back).

## Authorization (who may use the bot)

Bot is private. Only openids in `allowed_openids` in `state.json`
may use it. Anyone else is ignored: their messages are logged as
`[blocked: not authorized]` with no content, no `/search` is
collected from them, and nothing is replied. An empty allowlist
means nobody is allowed (never everybody) — this is a deliberate
change from the lobster plugin, whose default `allowFrom` is `["*"]`.

- Anyone: `/sid` in the bot chat -> the bot replies with that
  person's openid and the current chat target. They send that openid
  to the owner.
- Owner only (owner_openid, the first allowed openid):
  `/allow <openid>` adds one, `/revoke <openid>` removes it,
  `/allowed` lists the current list. A non-owner trying these is
  ignored silently.
- A stranger sending `/start` or `/help` gets one notice ("private
  bot, send /sid first") and nothing else.

- Allow the owner chat before replying to it. `allow` adds one
  openid to `allowed_openids` in `state.json`. The first allowed
  openid also becomes `owner_openid`.

```text
node ./bin/qqbot.mjs allow --openid <openid>
node ./bin/qqbot.mjs allowed
node ./bin/qqbot.mjs revoke --openid <openid>
```

- Group access is separate: `group_policy` is `open` (default, any
  group, still gated by @mention), `allowlist` (only groups in
  `group_allow_from`) or `disabled` (no group messages). Edit it in
  `state.json`; C2C access is always the allowlist above.

## Send a text message

- `send` calls `bot.sendText`. Text longer than 5000 characters is
  split on line boundaries into consecutive messages. `--reply-to`
  with a `message_id` sends it as a reply to that message.

```text
node ./bin/qqbot.mjs send --to qqbot:c2c:<openid> --text "Hello from Muse"
node ./bin/qqbot.mjs send --to qqbot:group:<groupid> --text "Hello group" --reply-to <message_id>
```

- Targets are `qqbot:c2c:<openid>` (private chat) or
  `qqbot:group:<groupid>` (group). A bare 32-hex / UUID openid is
  treated as C2C.

## Send a file

- `send-file` calls `bot.sendMedia` with a local file. `--kind` is
  `image` (default), `voice`, `video` or `file`. Large files use the
  SDK's chunked upload automatically.

```text
node ./bin/qqbot.mjs send-file --to qqbot:c2c:<openid> --file ~/workspace/your_files/report.pdf --kind file --caption "Your report"
```

## Message logging and daily AI summary

- `summary-data` prints the messages from the last N hours (default
  24) from `messages.jsonl`, so a Muse agent can write the summary.
  It never writes a summary itself.

```text
node ./bin/qqbot.mjs summary-data --hours 24
```

- The summary config lives in `state.json` under `summary_config`.
  Defaults: 07:00 Asia/Shanghai, last 24 hours, target `null`
  (set it to a `qqbot:c2c:<openid>` target once the owner is known).
  No daily summary cron exists yet for QQ — that is still to be set
  up, mirroring `telegram-daily-summary`.

## Recover from errors

- All commands return clean JSON errors, never a traceback:
  `{"ok": false, "error": "<message>"}` with exit code 1. A
  missing credential, an unparseable target, and a failed token
  fetch all surface this way.

- A 401 means the AppID/AppSecret is wrong or the secret was
  rotated. Check the env vars / `.env` first; a QR scan rotates
  the secret, so a pre-scan secret (including one pasted in chat
  earlier) stops working — re-run `login --persist` and restart
  the listen loop. Do not retry with the same secret in a loop.

- A gateway close 4914 (offline / sandbox-only) or 4915 (banned)
  is terminal for that run: fix it on the QQ Open Platform, do not
  restart into it.

- After a failed or timed-out send, check the current state with
  `summary-data` before trying again, because the first request may
  have completed. There is no passive-reply limiter ported here, so
  do not hammer replies to the same message.

## Limits

- This connector talks to QQ only as an official bot. It cannot read
  the user's personal QQ chats, groups the bot was never added to, or
  channels the bot does not administer. Group messages only arrive
  when the bot is @mentioned (or when `require_mention` is false).

- This connector cannot join a group on its own. The user must add
  the bot to a group first, or DM it (add it as a friend via the
  platform's "扫码聊天").

- This connector has no native Muse side chat entry like WhatsApp.
  Messages arrive only while `listen` runs. Nothing is received
  while no listen runs — unlike Telegram, QQ keeps no 24-hour update
  queue to poll later; the WebSocket gateway is live-only.

- Text messages are limited to 5000 characters per chunk. Files
  follow the QQ Bot API size limits. C2C streaming (`openStream`)
  is not exposed by this adapter.

- STT/TTS, voice transcription, scheduled
  proactive push, cron jobs, and the OpenClaw tools
  (`qqbot_platform_api`, `qqbot_remind`) were not ported. Ask Muse
  for those and they will be built as Muse-side steps, not as
  OpenClaw features. Inbound media download IS ported — see
  "Inbound media download" above — but it may still fail on this
  VM's egress (same section).

- `doctor`, `me` (without credentials), `send` (without
  credentials), `send-file` (without credentials), `listen`
  (without credentials), `allow`/`revoke`/`allowed` and
  `summary-data` were verified on 2026-12-08 (see Verification).
  `login --help` and its bad-argument errors were verified the same
  day. **Verified live on 2026-12-08:** the `login` QR scan
  succeeded (AppID <your-app-id>, owner openid set in `state.json`),
  `me` passed (token valid, gateway `api.sgroup.qq.com`) after the
  platform IP whitelist was emptied, and `listen --seconds 60`
  received 1 real C2C message ("你好", allowed). Still untested
  live: `login --persist` writing `.env`, the resident listen
  loop, the `qq-new-message` hook waking a reply worker, and a
  first persistent reply — all of those need the parent agent to
  run a fresh QR login with the user present. Also untested live:
  `send` / `send-file` with valid credentials (a `send` with the
  pre-scan secret failed `code 100016 invalid appid or secret`,
  because the QR scan had rotated the secret).

## Verification

- `node --check bin/qqbot.mjs` passes.
- `login --help` prints usage JSON, exit 0. `login --listen-seconds abc`,
  `login --timeout-seconds -5` and `login --timeout-seconds 0` all
  return clean `{"ok": false, "error": ...}` JSON, exit 1.
- `doctor` (no credentials): SDK 1.0.6 ok, Node v24.22.1 ok,
  credentials check fails cleanly, exit 1, no secret in output.
- `me`, `send`, `send-file`, `listen --seconds 5` (no credentials):
  all return `{"ok": false, "error": "missing QQBOT_APP_ID /
  QQBOT_APP_SECRET ..."}` with exit 1.
- `send --to badtarget` (dummy env credentials, no network call):
  clean `unparseable QQ target` error, exit 1.
- `me` (dummy credentials): clean `me failed: Network error getting
  access_token: ...` JSON error, exit 1, no secret leaked.
- `allow` / `allowed` / `revoke` / `summary-data --hours 24`
  (no credentials needed): work, exit 0; state returns to empty
  allowlist after the test revoke.
- **QR flow is verified live (2026-12-08).** A real scan by the
  user succeeded: `login_success`, `me` passed (token valid,
  gateway `api.sgroup.qq.com`), owner openid set in `state.json`,
  and `listen --seconds 60` received 1 real C2C message ("你好",
  allowed, logged to `messages.jsonl`). Two earlier scans failed
  only because the chat client showed a cached `qr.png` — a
  regenerated QR must be copied to a fresh filename before
  sending it. The whitelist was emptied on the platform first;
  before that, `me` failed with `接口访问源IP不在白名单`.
- `.env` persistence (2026-12-08): `node --check` passes;
  `login --help` shows `--persist`; `doctor` reports
  `persisted_credentials.exists`; with a temporary dummy `.env`,
  `doctor` shows credentials present (exit 0) and `me` fails
  cleanly on the dummy secret with no leak — the dummy file was
  deleted afterwards and `doctor` went back to present:false.
  `login --persist` itself, the resident listen loop, the
  `qq-new-message` hook's live wake, and a first persistent reply
  are still untested live (no QR scan was performed by this agent).
- Hook dry-runs (2026-12-08): `qq-new-message` dry-run is silent
  with no `.env`; with a temporary dummy `.env` it wakes with
  `pending_line_numbers: [1]` (the "你好" line). Watchdog cron
  `qqbot-watchdog` (every 5m) and hook `qq-new-message` (every 5s)
  are created and enabled; `watch.sh` refuses to start without
  `.env` (exit 1, clean message).
- Inbound media download (2026-12-08): `node --check` passes;
  `download --help` prints usage, exit 0; `download` with no
  `--message-id`, with an unknown message-id, and with an
  out-of-range `--index` all return clean JSON errors, exit 1;
  `doctor` still works (exit 0). End-to-end downloader test
  against a local HTTP server (not the QQ host): `download
  --message-id TEST-DOWNLOAD-001` saved a 64x64 PNG to
  `downloads/` in 35ms on attempt 1 and patched the logged line
  with `local_path` / `download_status: "ok"` — the synthetic
  test line and file were removed afterwards and
  `messages.jsonl` is back to its 7 real lines. **Not verified
  live:** a download of a real QQ image — the old line-3 URL
  was deliberately not retried (stale rkey, hanging host). A
  fresh image from the user, after the resident listen loop is
  restarted with the new code, is the only valid live test.

## Related skills

- [QQ adapter](~/workspace/custom-skills/qq_adapter/SKILL.md)

- Use `muse.skill_search` to find other skills and
  `muse.connector_search` to find other connectors.
