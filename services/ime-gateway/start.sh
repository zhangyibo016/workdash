#!/usr/bin/env bash
# Start (or restart) the IME REST gateway and its public quick tunnel.
#
#   ./services/ime-gateway/start.sh          start/restart, print the public URL
#   ./services/ime-gateway/start.sh status   show gateway, tunnel and URL
#   ./services/ime-gateway/start.sh stop     stop both
#
# The quick tunnel URL changes whenever the tunnel process restarts. For a
# stable hostname use a named Cloudflare tunnel, Caddy, or Tailscale instead.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$ROOT/services/ime-gateway"
PORT="${IME_PORT:-3006}"
LOG="$DIR/gateway.log"
TUNNEL_LOG="$DIR/tunnel.log"
URL_FILE="$DIR/public-url.txt"
PID_FILE="$DIR/gateway.pid"
TUNNEL_PID_FILE="$DIR/tunnel.pid"

mkdir -p "$DIR"
cd "$ROOT"

if ! grep -q '^IME_API_KEY=.\+' "$ROOT/.env" 2>/dev/null; then
  echo "!! IME_API_KEY is missing from $ROOT/.env" >&2
  exit 1
fi

port_pid() {
  lsof -ti ":$1" -sTCP:LISTEN 2>/dev/null || true
}

stop_gateway() {
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    sleep 1
  fi
  local pids
  pids="$(port_pid "$PORT")"
  if [ -n "$pids" ]; then
    echo "$pids" | xargs kill 2>/dev/null || true
    sleep 1
  fi
}

stop_tunnel() {
  if [ -f "$TUNNEL_PID_FILE" ] && kill -0 "$(cat "$TUNNEL_PID_FILE")" 2>/dev/null; then
    kill "$(cat "$TUNNEL_PID_FILE")" 2>/dev/null || true
    sleep 1
  fi
}

tunnel_url() {
  grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | head -1 || true
}

start_gateway() {
  stop_gateway
  echo "==> Starting IME gateway on 127.0.0.1:$PORT"
  nohup node --env-file="$ROOT/.env" "$DIR/server.mjs" >> "$LOG" 2>&1 &
  echo $! > "$PID_FILE"
  for _ in $(seq 1 20); do
    if curl -fsS -o /dev/null -m 1 "http://127.0.0.1:$PORT/api/ime/health" 2>/dev/null; then
      return 0
    fi
    sleep 0.5
  done
  echo "!! gateway did not become healthy — see $LOG" >&2
  exit 1
}

start_tunnel() {
  if [ -f "$TUNNEL_PID_FILE" ] && kill -0 "$(cat "$TUNNEL_PID_FILE")" 2>/dev/null; then
    local current
    current="$(tunnel_url)"
    if [ -n "$current" ]; then
      echo "==> Tunnel already up: $current"
      printf '%s\n' "$current" > "$URL_FILE"
      return 0
    fi
    stop_tunnel
  fi

  if ! command -v cloudflared >/dev/null 2>&1; then
    echo "!! cloudflared not found; gateway is local-only on 127.0.0.1:$PORT" >&2
    return 0
  fi

  echo "==> Starting Cloudflare quick tunnel"
  : > "$TUNNEL_LOG"
  nohup cloudflared tunnel --url "http://127.0.0.1:$PORT" --no-autoupdate \
    >> "$TUNNEL_LOG" 2>&1 &
  echo $! > "$TUNNEL_PID_FILE"

  for _ in $(seq 1 40); do
    local url
    url="$(tunnel_url)"
    if [ -n "$url" ]; then
      printf '%s\n' "$url" > "$URL_FILE"
      echo "==> Public URL: $url"
      return 0
    fi
    sleep 0.5
  done
  echo "!! tunnel URL not found — see $TUNNEL_LOG" >&2
  return 1
}

smoke() {
  local url key
  url="$(cat "$URL_FILE" 2>/dev/null || true)"
  key="$(grep '^IME_API_KEY=' "$ROOT/.env" | cut -d= -f2-)"
  echo "==> Local health"
  curl -fsS "http://127.0.0.1:$PORT/api/ime/health"; echo
  if [ -n "$url" ]; then
    echo "==> Public health"
    curl -fsS -m 15 "$url/api/ime/health" || echo "(public check failed: DNS 或网络暂不可达)"
    echo
    echo "==> Public suggest"
    curl -fsS -m 15 -H "Authorization: Bearer $key" \
      "$url/api/ime/suggest?q=%E5%BC%A0&limit=3" || echo "(public check failed: DNS 或网络暂不可达)"
    echo
  fi
}

case "${1:-start}" in
  start)
    start_gateway
    start_tunnel
    smoke
    ;;
  status)
    if [ -n "$(port_pid "$PORT")" ]; then
      echo "gateway: up on 127.0.0.1:$PORT (pid $(port_pid "$PORT"))"
    else
      echo "gateway: down"
    fi
    if [ -f "$TUNNEL_PID_FILE" ] && kill -0 "$(cat "$TUNNEL_PID_FILE")" 2>/dev/null; then
      echo "tunnel:  up (pid $(cat "$TUNNEL_PID_FILE")) $(tunnel_url)"
    else
      echo "tunnel:  down"
    fi
    ;;
  stop)
    stop_gateway
    stop_tunnel
    echo "stopped"
    ;;
  *)
    echo "usage: $0 [start|status|stop]" >&2
    exit 1
    ;;
esac
