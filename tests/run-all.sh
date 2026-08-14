#!/bin/bash
# 一键测试：启动所需本地服务 → 运行全部测试 → 无论成败都清理所有子进程
# 前置：/tmp/hls_plain 与 /tmp/hls_enc 已按 README 生成
set -uo pipefail
cd "$(dirname "$0")/.."

SERVER_PIDS=()
cleanup() {
  for p in "${SERVER_PIDS[@]:-}"; do
    kill "$p" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  echo ""
  echo "🧹 已清理全部测试服务"
}
trap cleanup EXIT

echo "🚀 启动测试服务..."
python3 -m http.server 8731 --directory /tmp/hls_enc --bind 127.0.0.1 >/dev/null 2>&1 & SERVER_PIDS+=($!)
python3 -m http.server 8732 --directory /tmp/hls_plain --bind 127.0.0.1 >/dev/null 2>&1 & SERVER_PIDS+=($!)
PORT=8789 node tests/ui/dev-server.mjs >/dev/null 2>&1 & SERVER_PIDS+=($!)
sleep 1

FAIL=0
for t in \
  tests/test_core.mjs \
  tests/test_edgefn.mjs \
  tests/test_proxy.mjs \
  tests/test_enc_local.mjs \
  tests/test_enc_seqiv.mjs \
  tests/mux_test.mjs
do
  echo ""
  echo "========== $t =========="
  node "$t" || FAIL=1
done

echo ""
if [ "$FAIL" -eq 0 ]; then
  echo "✅ 全部测试通过"
else
  echo "❌ 存在失败项"
fi
exit $FAIL
