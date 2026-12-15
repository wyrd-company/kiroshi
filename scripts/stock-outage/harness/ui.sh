#!/usr/bin/env bash
# User input through the X server. ui.sh click <css selector> | key <keys...> | type <text> | clicktext <text> | max
set -euo pipefail
. /harness/lib.sh
win() { xdotool search --onlyvisible --classname 'com.t3tools.t3code' | head -1; }
offset() { # client-area origin of the main window plus its chrome above the web contents
  local w; w=$(win); eval "$(xdotool getwindowgeometry --shell "$w")"
  local ih; ih=$(cdp_eval 'innerHeight' | tr -d '"')
  echo "$X $(( Y + HEIGHT - ih ))"
}
case "$1" in
  max) w=$(win); xdotool windowactivate --sync "$w"; xdotool windowmove "$w" 0 0 windowsize "$w" 1440 900; sleep 0.5 ;;
  focus) xdotool windowactivate --sync "$(win)" ;;
  click)
    read -r ox oy < <(offset)
    for _ in $(seq 12); do r=$(timeout 8 node /harness/cdp.mjs rect "$2" "${3:-}" || echo null); [ "$r" != "null" ] && break; sleep 0.25; done
    [ "$r" = "null" ] && { echo "no element $2" >&2; exit 1; }
    x=$(echo "$r" | jq '.x|floor'); y=$(echo "$r" | jq '.y|floor')
    act ui-click "target=$2" >/dev/null
    xdotool mousemove $((ox + x)) $((oy + y)) click 1 ;;
  clicktext)
    read -r ox oy < <(offset)
    for _ in $(seq 12); do r=$(cdp_eval "(() => { const want = $(printf '%s' "$2" | jq -Rs .); const first = e => (e.innerText||'').trim().split('\\n')[0].replace(/,\\s*$/, '').trim(); const els = [...document.querySelectorAll('button, a, [role=button], [role=menuitem], [role=menuitemradio], [role=option], [role=tab], label, span, div')].filter(e => e.offsetParent !== null && ((e.innerText||'').trim() === want || first(e) === want)); const exact = els.filter(e => (e.innerText||'').trim() === want); const pick = (exact.length ? exact : els); const el = pick[pick.length-1]; if (!el) return null; const r = el.getBoundingClientRect(); return {x: Math.floor(r.left + Math.min(r.width/2, 60)), y: Math.floor(r.top + r.height/2)}; })()" "${3:-t3code://app}" || echo null); [ "$r" != "null" ] && break; sleep 0.25; done
    [ "$r" = "null" ] && { echo "no element with text $2" >&2; exit 1; }
    act ui-clicktext "target=$2" >/dev/null
    xdotool mousemove $((ox + $(echo "$r" | jq .x))) $((oy + $(echo "$r" | jq .y))) click 1 ;;
  key) shift; xdotool windowactivate --sync "$(win)" >/dev/null 2>&1 || true; xdotool key --delay 120 "$@" ;;
  type) xdotool type --delay 40 "$2" ;;
  *) echo "usage" >&2; exit 2 ;;
esac
case "$1" in click|clicktext) ;; *) act "ui-$1" "target=${2:-}" >/dev/null ;; esac
echo "ui $* $(date -u +%FT%T.%3NZ)"
