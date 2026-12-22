#!/usr/bin/env bash
# Reports the current status of the supervised Kiroshi instance inside the development container.
set -euo pipefail
KIROSHI_SHARE="${KIROSHI_SHARE:-/usr/local/share/kiroshi}"
# shellcheck source=/dev/null
source "${KIROSHI_SHARE}/config.env"
CONFIG_FILE="${KIROSHI_CONFIG:-${KIROSHI_FEATURE_CONFIG_FILE:-}}"
ARGS=()
if [ -n "${CONFIG_FILE}" ]; then
  ARGS+=(--config "${CONFIG_FILE}")
fi
if [ -n "${KIROSHI_STATE_OVERRIDE:-}" ]; then
  ARGS+=(--state "${KIROSHI_STATE_OVERRIDE}")
fi
exec "${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" supervise status "${ARGS[@]}"
