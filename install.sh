#!/usr/bin/env sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$ROOT"
command -v node >/dev/null 2>&1 || { echo "需要 Node.js 22.15+。" >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "需要 npm。" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "需要 Python 3。" >&2; exit 1; }
npm install --ignore-scripts
mkdir -p data/channels data/login-entries
chmod 700 data data/channels data/login-entries
chmod +x bin/* install.sh
printf "%s\n" "安装完成；外发功能默认关闭。" "微信扫码：bin/weixin weixin-login" "QQ 凭证：bin/qq qq-credentials" "状态：bin/muse status；测试：npm test && python3 -m unittest -v"
