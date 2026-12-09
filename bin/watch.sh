#!/usr/bin/env bash
# qq-watch: start the resident QQ listen loop (WebSocket gateway).
# Mirrors the Telegram watch loop: setsid + disown so the process
# survives the session that started it. Requires .env (from
# `login --persist`); without it, listen fails cleanly with
# "missing QQBOT_APP_ID / QQBOT_APP_SECRET" and this script exits 1.
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"
if [ ! -f "$DIR/.env" ]; then
  echo "no .env in $DIR — run: node bin/qqbot.mjs login --persist (scan with mobile QQ) first" >&2
  exit 1
fi
if [ -f "$DIR/watch.pid" ] && kill -0 "$(cat "$DIR/watch.pid")" 2>/dev/null; then
  echo "listen already running, pid $(cat "$DIR/watch.pid")"
  exit 0
fi
setsid nohup node "$DIR/bin/qqbot.mjs" listen >> "$DIR/watch.log" 2>&1 < /dev/null & disown
echo $! > "$DIR/watch.pid"
sleep 5
if kill -0 "$(cat "$DIR/watch.pid")" 2>/dev/null; then
  echo "listen started, pid $(cat "$DIR/watch.pid")"
else
  echo "listen failed to start — see $DIR/watch.log" >&2
  exit 1
fi
