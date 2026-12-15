#!/usr/bin/env bash
# New thread on Replay (dev) "Write approval" in Supervised mode, which waits on a command approval.
# make-approval.sh <label>
set -euo pipefail
export DISPLAY=:99
label=$1
models='["Showcase","Plan and reads","Write approval","Question","Multi turn","Command output","Heavy turn","Long stream"]'
/harness/ui.sh click '[aria-label="New thread"]'
sleep 1.5
/harness/ui.sh click "$(node /harness/cdp.mjs eval "(() => { const m = $models; const b = [...document.querySelectorAll('button[aria-label]')].find(b => b.offsetParent && m.includes(b.getAttribute('aria-label'))); return b ? 'button[aria-label=\"' + b.getAttribute('aria-label') + '\"]' : ''; })()" | jq -r .)"
sleep 1
/harness/ui.sh clicktext "Write approval"
sleep 0.8
xdotool key Escape; sleep 0.4
if [ "$(node /harness/cdp.mjs eval '!!document.querySelector("[aria-label=\"Permissions: Supervised\"]")')" != true ]; then
  /harness/ui.sh click '[aria-label^="Permissions: "]'; sleep 0.8
  /harness/ui.sh click '[aria-label="Supervised"]'; sleep 0.6
  xdotool key Escape; sleep 0.3
fi
if [ "$(node /harness/cdp.mjs eval '!!document.querySelector("[aria-label=\"Permissions: Supervised\"]")')" != true ]; then echo "permission mode is not Supervised" >&2; exit 1; fi
/harness/ui.sh click '[contenteditable=true]'
xdotool type --delay 25 "Synthetic approval request $label"
xdotool key Return
sleep 4
node /harness/cdp.mjs state
