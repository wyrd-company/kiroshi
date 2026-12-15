#!/usr/bin/env bash
# Launch the installed stock Desktop with updates disabled. Set T3_EXTRA_ARGS=--remote-debugging-port=9222 for DevTools observation (page state, events, element positions, scrolling rows into view).
set -euo pipefail
. /harness/lib.sh
export T3CODE_DISABLE_AUTO_UPDATE=1
pgrep -x t3code >/dev/null && { echo "already running"; exit 0; }
cd "$HOME"
act desktop-launch "args=${T3_EXTRA_ARGS:-}" >/dev/null
nohup /usr/bin/t3code ${T3_EXTRA_ARGS:-} >>/evidence/logs/desktop.log 2>&1 &
echo "desktop pid $!  started $(date -u +%FT%T.%3NZ)"
