#!/usr/bin/env bash
# Build WorkDash and deploy it to the standalone runtime on :3004.
#
# Why this script exists: `next build` regenerates .next/standalone from
# scratch, which wipes the static/ and public/ trees that Next deliberately
# does NOT copy into standalone output. Copying them is a required manual
# step, so build and deploy must never be run separately.

set -euo pipefail

cd "$(dirname "$0")"
ROOT="$PWD"
APP_PORT="${APP_PORT:-3004}"

echo "==> Building"
pnpm build

# Any of these three dirs is a full standalone runtime (~338MB each). On the
# happy path they are swapped and deleted below, but an interrupted deploy
# (Ctrl-C, a failed cp, a full disk) leaves them behind with no one to reclaim
# them. Worse: if standalone.old survives to the next run, the `mv` below moves
# the current runtime *inside* it (mv into an existing directory nests rather
# than replacing), so the orphan silently grows by another 338MB every time.
echo "==> Reclaiming orphaned build directories"
rm -rf "$ROOT/.next/standalone.old" "$ROOT/.next/deploy-stage"

echo "==> Assembling standalone runtime"
# Copy into a staging dir first, then swap, so a failed build never leaves a
# half-populated runtime directory behind.
STAGE="$ROOT/.next/deploy-stage"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp -R "$ROOT/.next/standalone/." "$STAGE/"
rm -rf "$STAGE/.next/static" "$STAGE/public"
cp -R "$ROOT/.next/static" "$STAGE/.next/static"
cp -R "$ROOT/public" "$STAGE/public"
[ -f "$ROOT/.env" ] && cp "$ROOT/.env" "$STAGE/.env"

# If we die between here and the final rm, reclaim both trees rather than
# leaving a 338MB orphan. The live runtime is only ever reachable at
# .next/standalone, which this never touches.
swap_done=0
cleanup_orphans() {
  [ "$swap_done" -eq 1 ] && return 0
  rm -rf "$ROOT/.next/standalone.old" "$ROOT/.next/deploy-stage" 2>/dev/null || true
}
trap cleanup_orphans EXIT INT TERM

# Atomic-ish swap: move current runtime aside, move staged one in, then delete.
if [ -d "$ROOT/.next/standalone" ]; then
  mv "$ROOT/.next/standalone" "$ROOT/.next/standalone.old"
fi
mv "$STAGE" "$ROOT/.next/standalone"
rm -rf "$ROOT/.next/standalone.old"
swap_done=1
trap - EXIT INT TERM

echo "==> Restarting Next.js on :$APP_PORT"
# The process renames itself to `next-server (vX)`, so pkill -f on the script
# path will not match it. Resolve the PID by listening port instead.
# -sTCP:LISTEN is required: plain `lsof -ti :3004` also matches the Hermes
# proxy, which holds an established outbound connection to the app port.
if PIDS=$(lsof -ti ":$APP_PORT" -sTCP:LISTEN 2>/dev/null); then
  echo "$PIDS" | xargs kill -9 2>/dev/null || true
fi
sleep 2

nohup env PORT="$APP_PORT" node "$ROOT/.next/standalone/server.js" \
  >> "$ROOT/workdash.log" 2>&1 &

echo "==> Waiting for readiness"
for _ in $(seq 1 30); do
  if curl -fsS -o /dev/null -m 2 "http://127.0.0.1:$APP_PORT/"; then
    echo "==> Ready on http://127.0.0.1:$APP_PORT"
    exit 0
  fi
  sleep 1
done

echo "!! Server did not become ready in 30s — check $ROOT/workdash.log" >&2
exit 1
