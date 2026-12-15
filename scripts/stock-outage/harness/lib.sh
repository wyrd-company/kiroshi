#!/usr/bin/env bash
# Shared helpers for the harness scripts. Source it: . /harness/lib.sh
# Every user action and every start or end event is appended to /evidence/logs/actions.jsonl
# with the UTC time taken immediately before or after the step it names.
export DISPLAY=:99 PATH=$HOME/.local/bin:$PATH
ACTIONS=/evidence/logs/actions.jsonl
REPLAY_MODELS='["Showcase","Plan and reads","Write approval","Question","Multi turn","Command output","Heavy turn","Long stream"]'

now() { date -u +%FT%T.%3NZ; }
# act <action> [key=value ...]: values are recorded as strings.
act() {
  local action=$1 at; shift
  at=$(now)
  local args=(--arg at "$at" --arg action "$action")
  for kv in "$@"; do args+=(--arg "${kv%%=*}" "${kv#*=}"); done
  jq -cn "${args[@]}" '$ARGS.named' | tee -a "$ACTIONS"
}
# DevTools read with a time limit, so an unresponsive page cannot stall the harness.
cdp_eval() { timeout 8 node /harness/cdp.mjs eval "$1" "${2:-t3code://app}"; }
desktop_count() { pgrep -c -x t3code; }

# The backend's own view of a thread, by exact title, through the bundled t3 CLI.
backend_thread() {
  t3 thread list --project "$HOME/project" --json 2>/dev/null | jq -c --arg t "$1" 'map(select(.title == $t)) | first // empty'
}

# Make a sidebar row visible and click it. The Working section can be collapsed.
open_thread() {
  local title=$1 selector
  selector="[aria-label^=\"$title, \"]"
  if [ "$(cdp_eval "!!document.querySelector('$selector')")" != true ]; then
    /harness/ui.sh clicktext "Working" >/dev/null 2>&1 || true
    sleep 0.8
  fi
  if [ "$(cdp_eval "!!document.querySelector('$selector')")" != true ]; then
    /harness/ui.sh clicktext "Working" >/dev/null 2>&1 || true
    sleep 0.8
  fi
  # A long sidebar can hold the row below the fold; scroll it into view as a user would.
  cdp_eval "document.querySelector('$selector')?.scrollIntoView({block: 'center'}) ?? null" >/dev/null || true
  sleep 0.4
  /harness/ui.sh click "$selector" >/dev/null
  act open-thread "title=$title"
  sleep 2
}

# Keep the main window at the full 1440x900 display, so menus and pickers fit on screen.
ensure_max() {
  local w; w=$(xdotool search --onlyvisible --classname 'com.t3tools.t3code' | head -1)
  [ -n "$w" ] || return 0
  eval "$(xdotool getwindowgeometry --shell "$w")"
  [ "$WIDTH" = 1440 ] && [ "$HEIGHT" -ge 860 ] || { /harness/ui.sh max >/dev/null; act window-maximized "was=${WIDTH}x${HEIGHT}" >/dev/null; }
}

# Choose a Replay scenario in the composer's model picker, waiting for the provider to be listed.
pick_model() {
  local model=$1 chip
  ensure_max
  for attempt in $(seq 20); do
    chip=$(cdp_eval "(() => { const m = $REPLAY_MODELS; const b = [...document.querySelectorAll('button[aria-label]')].find(b => b.offsetParent && m.includes(b.getAttribute('aria-label'))); return b ? b.getAttribute('aria-label') : ''; })()" | jq -r .)
    if [ -n "$chip" ]; then
      /harness/ui.sh click "button[aria-label=\"$chip\"]" >/dev/null
      sleep 1
      if /harness/ui.sh clicktext "$model" >/dev/null 2>&1; then
        sleep 0.6; xdotool key Escape; sleep 0.4
        [ "$(cdp_eval "!!document.querySelector('button[aria-label=\"$model\"]')")" = true ] && { act pick-model "model=$model" "attempts=$attempt"; return 0; }
      fi
      xdotool key Escape; sleep 0.4
    fi
    sleep 1.5
  done
  echo "Replay scenario $model never appeared in the model picker" >&2
  return 1
}

set_permissions() {
  local mode=$1
  [ "$(cdp_eval "!!document.querySelector('[aria-label=\"Permissions: $mode\"]')")" = true ] && return 0
  /harness/ui.sh click '[aria-label^="Permissions: "]' >/dev/null; sleep 0.8
  /harness/ui.sh click "[aria-label=\"$mode\"]" >/dev/null; sleep 0.6
  xdotool key Escape; sleep 0.3
  [ "$(cdp_eval "!!document.querySelector('[aria-label=\"Permissions: $mode\"]')")" = true ] || { echo "permissions are not $mode" >&2; return 1; }
  act set-permissions "mode=$mode"
}

# Type into the composer at the end of any text already there.
compose() {
  /harness/ui.sh click '[contenteditable=true]' >/dev/null
  xdotool key ctrl+End
  xdotool type --delay 25 "$1"
}
