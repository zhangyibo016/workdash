#!/usr/bin/env zsh
# Start (or restart) the WorkDash stack.
#
#   ./start.sh            start anything that is not already up
#   ./start.sh stop       stop the app, the proxy and the collector
#   ./start.sh restart    stop everything, then start it again
#   ./start.sh toggle     stop if anything is up, otherwise start (one-click)
#   ./start.sh status     show what is running
#
# Ports: Next.js app on 3004, Hermes proxy on 3003 (the one you open).
# If you changed frontend code, use ./deploy.sh instead — that rebuilds first.

set -u
cd "${0:A:h}"

APP_PORT="${APP_PORT:-3004}"
PROXY_PORT="${PROXY_PORT:-3003}"
LOG="$PWD/workdash.log"

# -sTCP:LISTEN matters: without it lsof also returns PIDs that merely hold an
# established connection to the port (the proxy connects out to 3004), which
# would make stop_port kill the proxy along with the app.
port_pid() { lsof -ti ":$1" -sTCP:LISTEN 2>/dev/null; }

stop_port() {
  local port="$1" name="$2" pids
  pids=$(port_pid "$port")
  if [[ -n "$pids" ]]; then
    echo "==> Stopping $name (:$port) — PID ${pids//$'\n'/ }"
    echo "$pids" | xargs kill -9 2>/dev/null || true
    sleep 1
  fi
}

start_app() {
  if [[ -n "$(port_pid $APP_PORT)" ]]; then
    echo "==> App already up on :$APP_PORT"
    return
  fi
  echo "==> Starting app on :$APP_PORT"
  PORT=$APP_PORT HOSTNAME=127.0.0.1 nohup node .next/standalone/server.js >> "$LOG" 2>&1 &
}

start_proxy() {
  if [[ -n "$(port_pid $PROXY_PORT)" ]]; then
    echo "==> Proxy already up on :$PROXY_PORT"
    return
  fi
  echo "==> Starting Hermes proxy on :$PROXY_PORT"
  PROXY_PORT=$PROXY_PORT APP_PORT=$APP_PORT nohup node scripts/hermes-proxy.mjs >> hermes-proxy.log 2>&1 &
}

wait_ready() {
  local port="$1" label="$2"
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null -m 2 "http://127.0.0.1:$port/"; then
      echo "==> $label ready on http://127.0.0.1:$port"
      return 0
    fi
    sleep 1
  done
  echo "!! $label did not come up on :$port — see $LOG" >&2
  return 1
}

collector_up() { launchctl list 2>/dev/null | grep -q com.yungu.collector; }
collector_pid() { launchctl list 2>/dev/null | awk '/com.yungu.collector/{print $1}'; }

# The collector is a launchd agent with KeepAlive, so kill -9 would just make
# launchd respawn it. bootout is the only thing that actually stops it — and it
# leaves the plist on disk, so bootstrap brings it back.
stop_collector() {
  if collector_up; then
    echo "==> Stopping yungu collector (launchd)"
    launchctl bootout "gui/$(id -u)/com.yungu.collector" 2>/dev/null || true
    sleep 1
  fi
}

start_collector() {
  if collector_up; then
    echo "==> yungu collector already up"
    return
  fi
  local plist="$HOME/Library/LaunchAgents/com.yungu.collector.plist"
  if [[ ! -f "$plist" ]]; then
    echo "!! $plist missing — collector not started" >&2
    return
  fi
  echo "==> Starting yungu collector (launchd)"
  launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null || true
  sleep 1
}

anything_up() {
  [[ -n "$(port_pid $PROXY_PORT)" ]] || [[ -n "$(port_pid $APP_PORT)" ]] || collector_up
}

status() {
  for p in $PROXY_PORT $APP_PORT; do
    pids=$(port_pid $p)
    if [[ -n "$pids" ]]; then
      echo "  :$p  up    PID $pids"
    else
      echo "  :$p  down"
    fi
  done
  if collector_up; then
    echo "  yungu collector  up    PID $(collector_pid)"
  else
    echo "  yungu collector  down"
  fi
}

# postgresql is intentionally left running: it is a shared brew service and
# stopping it would slow the next start more than it saves.
stop_all() {
  stop_port $PROXY_PORT "Hermes proxy"
  stop_port $APP_PORT "app"
  stop_collector
}

start_all() {
  # Database first — the app needs it during boot.
  if ! /opt/homebrew/opt/postgresql@16/bin/pg_isready -h 127.0.0.1 -q 2>/dev/null; then
    echo "==> Starting postgresql@16"
    brew services start postgresql@16 >/dev/null 2>&1
    sleep 4
  fi

  start_app
  start_proxy
  start_collector
  wait_ready $APP_PORT "App" || exit 1
  wait_ready $PROXY_PORT "Proxy" || exit 1

  echo
  echo "WorkDash:  http://127.0.0.1:$PROXY_PORT/yungu"
}

case "${1:-start}" in
  status)
    status
    exit 0
    ;;

  stop)
    stop_all
    echo
    status
    exit 0
    ;;

  toggle)
    if anything_up; then
      echo "==> WorkDash is up — stopping"
      stop_all
      echo
      status
    else
      start_all
    fi
    exit 0
    ;;

  restart)
    echo "==> Restarting WorkDash"
    stop_all
    echo
    start_all
    exit 0
    ;;

  start)
    start_all
    exit 0
    ;;

  *)
    cat >&2 <<EOF
usage: $0 [start|stop|restart|toggle|status]

  start     bring up the app, proxy and collector (skips what is already up)
  stop      shut them all down
  restart   stop, then start
  toggle    stop if anything is running, otherwise start  ← one-click switch
  status    what is running right now
EOF
    exit 1
    ;;
esac
