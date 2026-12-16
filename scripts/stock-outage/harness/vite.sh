#!/usr/bin/env bash
# Start or stop only the stock signed development frontend: vite.sh start <log name> | stop | status
set -uo pipefail
. /harness/lib.sh
case "$1" in
  start)
    cd /work/t3code
    act vite-start-command "log=$2" >/dev/null
    setsid nohup nice -n 10 vp run dev:web >>"/evidence/logs/$2.log" 2>&1 < /dev/null &
    echo $! >/tmp/vite.pgid
    echo "vite start requested $(date -u +%FT%T.%3NZ) pgid $!"
    for i in $(seq 240); do
      if curl -s -o /dev/null http://127.0.0.1:5733/; then act vite-port-open >/dev/null; echo "vite listening $(date -u +%FT%T.%3NZ) after ${i}x0.25s"; exit 0; fi
      sleep 0.25
    done
    echo "vite did not answer within 60s"; exit 1 ;;
  stop)
    # Like Ctrl+C in the terminal running `vp run dev:web`: SIGINT to its foreground process group.
    pgid=$(cat /tmp/vite.pgid)
    tree() { local p=$1; echo "$p"; for c in $(ps -o pid= --ppid "$p"); do tree "$c"; done; }
    pids=$(tree "$pgid" | tr '\n' ' ')
    echo "frontend service processes: $pids"
    echo "SIGINT to group $pgid at $(date -u +%FT%T.%3NZ)"
    act vite-sigint "processes=$pids" >/dev/null
    kill -INT -- "-$pgid"
    for _ in $(seq 60); do alive=$(for p in $pids; do kill -0 "$p" 2>/dev/null && echo "$p"; done); [ -z "$alive" ] && break; sleep 0.25; done
    if [ -n "$alive" ]; then echo "still alive after 15s: $alive; SIGTERM"; kill -TERM $alive; sleep 2; fi
    act vite-stopped >/dev/null
    echo "frontend service gone $(date -u +%FT%T.%3NZ)"
    curl -s -o /dev/null -w 'port 5733 after stop: %{http_code}\n' http://127.0.0.1:5733/ || echo "port 5733 refused"
    echo "still running: desktop=$(pgrep -c -x t3code) replay-agents=$(pgrep -fc dev-replay-agent.ts) backend=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" ;;
  status)
    ps -o pid,pgid,cmd -e | grep -E "dev:web|dev-runner|vite-plus-core|apps/web" | grep -v grep | cut -c1-160; curl -s -o /dev/null -w '5733 -> %{http_code}\n' http://127.0.0.1:5733/ ;;
esac
