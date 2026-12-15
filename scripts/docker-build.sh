#!/usr/bin/env bash
# 构建 app 镜像：串行锁 + 构建耗时/镜像体积 + 运行期依赖自检。
#
#   ./scripts/docker-build.sh                # 建镜像 + verify（默认）
#   ./scripts/docker-build.sh --no-verify
#   ./scripts/docker-build.sh --only-verify  # 不构建，只对当前 :latest 跑自检
#   ./scripts/docker-build.sh --prune        # 构建后把 BuildKit 缓存压回预算内
#
# 为什么要有这个脚本（而不是直接 docker compose build）：
#   1) 并发锁。这台机器 6 核 / 7.4G，同一时间跑两个 build 只会一起变慢：
#      两个 bake 会重复解析 935 个依赖、重复导出 1G 级层（2026-10-14 就是这样）。
#   2) 跑完自检。运行镜像只带 Next 追踪出来的依赖，漏包要在构建期报错，
#      不要等 /api 500 或桥接容器 crash-loop 才发现。
#   3) 打印体积和耗时，让「优化有没有生效」是可比较的数字。
#
# 构建缓存：Dockerfile 里用了两个 BuildKit cache mount（wd-pnpm-store / wd-next-cache），
# 跨构建复用，避免 935 个依赖全量重下、webpack 冷编译。它们和层缓存一起受 BuildKit GC
# 预算约束（根盘用到 ~80% 时缓存会被淘汰，下次构建就又变成全量重来）——
# 预算与清理方式见 docs/docker-build-optimization.md。
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
IMAGE="personaldash-share-app:latest"
LOCK="/tmp/workdash-docker-build.lock"
VERIFY=1
PRUNE=0
ONLY_VERIFY=0
for arg in "$@"; do
  case "$arg" in
    --no-verify) VERIFY=0 ;;
    --prune) PRUNE=1 ;;
    --only-verify) ONLY_VERIFY=1; VERIFY=1 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

if [ "$ONLY_VERIFY" = 1 ]; then
  exec docker run --rm --entrypoint node \
    -v "$PWD/scripts/check-runtime-requires.mjs:/tmp/check.mjs:ro" "$IMAGE" /tmp/check.mjs
fi

exec 9>"$LOCK"
if ! flock -n 9; then
  echo "另一个构建正在运行（锁：$LOCK）。等它结束，或先看看：" >&2
  echo "  ps -eo pid,etime,cmd | grep -E 'compose build|buildx bake'" >&2
  exit 1
fi

t0=$(date +%s)
echo "==> docker compose build app"
docker compose build app
echo "==> verify（运行期依赖自检）"
verify_rc=0
if [ "$VERIFY" = 1 ]; then
  docker run --rm --entrypoint node \
    -v "$PWD/scripts/check-runtime-requires.mjs:/tmp/check.mjs:ro" "$IMAGE" /tmp/check.mjs || verify_rc=$?
else
  echo "    已跳过（--no-verify）"
fi
echo "==> 用时 $(( $(date +%s) - t0 ))s"
docker image inspect "$IMAGE" --format '==> 镜像体积 {{.Size}} bytes'

# 自检失败也要把耗时/体积打出来：这两行是「优化有没有生效」的唯一可比数字，
# 不该被 verify 的退出码吞掉（set -e 会让脚本直接死在上面那行）。
if [ "$verify_rc" != 0 ]; then
  echo "==> verify 失败（exit $verify_rc）：镜像没有发布给容器使用，按上面的修法补依赖后重跑" >&2
  exit "$verify_rc"
fi

if [ "$PRUNE" = 1 ]; then
  echo "==> 压缩构建缓存（保留 6G）"
  docker builder prune -f --keep-storage 6GB || true
  docker image prune -f || true
fi
