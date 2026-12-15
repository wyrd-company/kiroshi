#!/usr/bin/env bash
# Start or stop the passive DevTools event log: watch.sh start|stop
case "$1" in
  start) [ -f /tmp/cdp-watch.pid ] && kill -0 "$(cat /tmp/cdp-watch.pid)" 2>/dev/null && { echo "watch running"; exit 0; }
         nohup node /harness/cdp.mjs watch /evidence/logs/cdp-events.jsonl >/tmp/cdp-watch.log 2>&1 & echo $! >/tmp/cdp-watch.pid; echo "watch pid $!" ;;
  stop) [ -f /tmp/cdp-watch.pid ] && kill "$(cat /tmp/cdp-watch.pid)" 2>/dev/null; rm -f /tmp/cdp-watch.pid; echo "watch stopped" ;;
esac
