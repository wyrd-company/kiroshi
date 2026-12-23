#!/usr/bin/env sh
# Foreground entrypoint for the Kiroshi container image.
# Uses `exec` so Node.js runs directly as PID 1: SIGTERM/SIGINT shuts Kiroshi down cleanly,
# and any unexpected exit stops the container and terminates every worker in its PID namespace.
# Container defaults live in /etc/kiroshi/config.yml so mounting a custom /etc/kiroshi/config.yml,
# setting KIROSHI_CONFIG / --config, or setting KIROSHI_* env vars all follow the precedence ladder.
set -eu

if [ "$#" -gt 0 ]; then
  case "$1" in
    run|serve|agent|config|supervise|mcp-adapter|fingerprint|status|version|--version|-v|--help|-h)
      exec kiroshi-service "$@"
      ;;
  esac
fi

exec kiroshi-service run "$@"
