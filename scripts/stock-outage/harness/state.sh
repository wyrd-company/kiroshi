#!/usr/bin/env bash
# Builds a trial's starting state through the UI and proves it.
#   state.sh <label>            pending approval "Synthetic approval request <label>" (Supervised,
#                               Write approval), then running stream "Synthetic stream <label>"
#                               (Long stream, about 18 minutes) with the unsent draft
#                               "Unsent draft <label> keep me", left open; then check-state.sh --require
#   state.sh approval <label>   only the pending approval, for an action that settles it
set -euo pipefail
. /harness/lib.sh

wait_backend() { # wait_backend <title> <jq condition> <seconds>
  for _ in $(seq $(( $3 * 2 ))); do
    [ "$(backend_thread "$1" | jq -r "$2" 2>/dev/null)" = true ] && return 0
    sleep 0.5
  done
  echo "backend never reported $2 for $1" >&2; return 1
}

approval() {
  local title="Synthetic approval request $1"
  /harness/ui.sh click '[aria-label="New thread"]' >/dev/null; sleep 1.5
  pick_model "Write approval"
  set_permissions Supervised
  compose "$title"; act send "thread=$title" >/dev/null; xdotool key Return
  wait_backend "$title" '.waitingForInput == true' 30
  act approval-pending "thread=$title"
}

stream() {
  local title="Synthetic stream $1"
  /harness/ui.sh click '[aria-label="New thread"]' >/dev/null; sleep 1.5
  pick_model "Long stream"
  compose "$title"; act send "thread=$title" >/dev/null; xdotool key Return
  wait_backend "$title" '.status == "running" and .itemCount > 2' 30
  sleep 1
  compose "Unsent draft $1 keep me"
  act draft-typed "thread=$title" "draft=Unsent draft $1 keep me"
}

case "$1" in
  approval) approval "$2" ;;
  *) approval "$1"; stream "$1"; sleep 1; /harness/check-state.sh "setup-$1" "$1" --require ;;
esac
