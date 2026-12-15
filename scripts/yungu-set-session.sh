#!/usr/bin/env bash
# scripts/yungu-set-session.sh — 把浏览器中的云谷 SESSION cookie 写入 ~/.yungu/session.json
#
# 用法：
#   1. 浏览器打开云谷平台并登录（例如 https://task.yungu.org 或你的实例域名）
#   2. 打开 DevTools → Application → Cookies → 复制 SESSION 的值（32+ 位十六进制串）
#   3. 运行本脚本：scripts/yungu-set-session.sh <SESSION> <baseUrl>
#      例如：scripts/yungu-set-session.sh abc123... https://task.yungu.org
#
# 写入位置由 YUNGU_SESSION_HOST_PATH 决定（.env 中配置）。若未设置，
# 默认写到 host 用户 HOME 下的 .yungu/session.json。

set -euo pipefail

SESSION_ID="${1:-}"
BASE_URL="${2:-https://task.yungu.org}"

if [[ -z "$SESSION_ID" ]]; then
  echo "usage: $0 <SESSION_cookie_value> [baseUrl]" >&2
  echo "  默认 baseUrl=https://task.yungu.org" >&2
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# 尝试从 .env 读取路径
TARGET_DIR="${YUNGU_SESSION_HOST_PATH:-}"
if [[ -z "$TARGET_DIR" && -f "$REPO_ROOT/.env" ]]; then
  TARGET_DIR=$(grep -oP '^YUNGU_SESSION_HOST_PATH=\K.*' "$REPO_ROOT/.env" || true)
fi
if [[ -z "$TARGET_DIR" ]]; then
  TARGET_DIR="$HOME/.yungu"
fi

mkdir -p "$TARGET_DIR"
TARGET_PATH="$TARGET_DIR/session.json"

umask 077
# 用新 session 向平台要当前用户身份（userId/studentNo/...）。
# userId 是「标记为已提交」的必需字段：buildMarkSubmittedPayload 拿它填
# userIds，缺失时平台会回「当前学生没有收到这个任务」。拉取失败不致命，
# 任务快照的 stuId 能兜底，但仍提示人工补齐。
IDENTITY_JSON="$(curl -s --max-time 15 "${BASE_URL}/api/currentUser" \
  -H "cookie: SESSION=${SESSION_ID}; cookie-language=cn" \
  -H "accept: application/json" 2>/dev/null || true)"

python3 - "$TARGET_PATH" "$SESSION_ID" "$BASE_URL" "$IDENTITY_JSON" <<'PYEOF'
import json, sys
target, session_id, base_url, identity_raw = sys.argv[1:5]
session = {"sessionId": session_id, "baseUrl": base_url}
try:
    content = json.loads(identity_raw).get("content") or {}
    for key in ("userId", "studentNo", "loginId", "schoolId", "grade", "stage"):
        if content.get(key) is not None:
            session[key] = content[key]
except (ValueError, AttributeError):
    pass
with open(target, "w") as f:
    json.dump(session, f, ensure_ascii=False, indent=2)
    f.write("\n")
print("已写入字段: " + ", ".join(sorted(session.keys())))
PYEOF

echo "✅ 已写入: $TARGET_PATH"
chmod 644 "$TARGET_PATH" 2>/dev/null || true

# 触发采集器立即重跑一次
if docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^workdash-yungu-bridge$'; then
  echo "→ 通知容器 workdash-yungu-bridge 启动采集"
  docker restart workdash-yungu-bridge >/dev/null
  sleep 3
  docker logs --tail 8 workdash-yungu-bridge 2>&1 | sed 's/^/  /'
fi

if curl -s --max-time 5 http://localhost:3003/api/yungu/tasks 2>/dev/null >/dev/null; then
  echo "→ 触发一次 app 内 refresh"
  curl -s -X POST http://localhost:3003/api/yungu/refresh | python3 -m json.tool 2>/dev/null | head -20
fi
