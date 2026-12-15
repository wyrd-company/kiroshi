#!/usr/bin/env bash
# New thread on Replay (dev) "Long stream" (about 18 minutes of streaming), then an unsent draft in its composer.
# make-stream.sh <label>
set -euo pipefail
export DISPLAY=:99
label=$1
models='["Showcase","Plan and reads","Write approval","Question","Multi turn","Command output","Heavy turn","Long stream"]'
/harness/ui.sh click '[aria-label="New thread"]'
sleep 1.5
/harness/ui.sh click "$(node /harness/cdp.mjs eval "(() => { const m = $models; const b = [...document.querySelectorAll('button[aria-label]')].find(b => b.offsetParent && m.includes(b.getAttribute('aria-label'))); return b ? 'button[aria-label=\"' + b.getAttribute('aria-label') + '\"]' : ''; })()" | jq -r .)"
sleep 1
/harness/ui.sh clicktext "Long stream"
sleep 0.8
xdotool key Escape; sleep 0.4
/harness/ui.sh click '[contenteditable=true]'
xdotool type --delay 25 "Synthetic stream $label"
xdotool key Return
sleep 4
/harness/ui.sh click '[contenteditable=true]'
xdotool type --delay 25 "Unsent draft $label keep me"
sleep 1
node /harness/cdp.mjs state
