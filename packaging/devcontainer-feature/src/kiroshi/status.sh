#!/usr/bin/env bash
# Reports the current status of the supervised Kiroshi instance inside the development container.
set -euo pipefail
# shellcheck source=/dev/null
source /usr/local/share/kiroshi/config.env
STATE="${KIROSHI_STATE_OVERRIDE:-${KIROSHI_STATE}}"
exec "${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" supervise status --state "${STATE}"
