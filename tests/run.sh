#!/usr/bin/env bash
# 一键运行浏览器验证。优先使用项目 node_modules；容器内无本地依赖时回退到全局预装 Playwright。
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -d node_modules/playwright ]; then
  export NODE_PATH="$PWD/node_modules${NODE_PATH:+:$NODE_PATH}"
else
  export NODE_PATH="/opt/node-22/lib/node_modules${NODE_PATH:+:$NODE_PATH}"
fi

# Playwright 定位预装 Chromium（chromium-1255）。
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"

/opt/node-22/bin/node tests/run-checks.mjs 2>&1 | tee records/check-run.log
