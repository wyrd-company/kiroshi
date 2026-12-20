#!/usr/bin/env sh
# Foreground entrypoint for the Kiroshi container image.
# Uses `exec` so Node.js runs directly as PID 1: SIGTERM/SIGINT shuts Kiroshi down cleanly,
# and any unexpected exit stops the container and terminates every worker in its PID namespace.
set -eu

if [ "$#" -gt 0 ]; then
  case "$1" in
    run|serve|agent|supervise|mcp-adapter|fingerprint|status|version|--version|-v|--help|-h)
      exec kiroshi-service "$@"
      ;;
  esac
fi

ROLE="${KIROSHI_ROLE:-combined}"
STATE="${KIROSHI_STATE:-/var/lib/kiroshi}"

exec kiroshi-service run --role "${ROLE}" --state "${STATE}" "$@"
