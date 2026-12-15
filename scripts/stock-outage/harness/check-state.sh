#!/usr/bin/env bash
# Checks the four tracked items for a trial label: check-state.sh <tag> <label> [--require] [--navigate]
#   route     the window shows the stream thread
#   draft     its composer holds "Unsent draft <label> keep me" (or $DRAFT)
#   turn      the backend reports the stream running and its item count grows over 3 seconds
#   approval  the backend reports the approval thread waiting for input, and the sidebar marks it
# The backend items come from the bundled t3 CLI, so they are checked even when the page is
# Desktop's unavailable page or does not answer. --navigate records the route first, then opens the
# stream thread to read the draft. --require exits 1 unless all four pass.
set -uo pipefail
. /harness/lib.sh
tag=$1 label=$2; shift 2
require=false navigate=false
for flag in "$@"; do case $flag in --require) require=true ;; --navigate) navigate=true ;; esac; done
stream="Synthetic stream $label" approval="Synthetic approval request $label" draft=${DRAFT:-"Unsent draft $label keep me"}

page() {
  cdp_eval '(() => { const c = document.querySelector("[contenteditable=true], textarea"); return { href: location.href, title: document.title, composer: c ? (c.value ?? c.innerText).trim() : null, rows: [...new Set([...document.querySelectorAll("[aria-label]")].map(e => e.getAttribute("aria-label")).filter(l => /^Synthetic /.test(l)))] }; })()' 2>/dev/null || echo null
}
s1=$(backend_thread "$stream"); a=$(backend_thread "$approval"); p=$(page)
sleep 3
s2=$(backend_thread "$stream")
sid=$(echo "$s1" | jq -r '.threadId // ""')
route=$(echo "$p" | jq -r --arg sid "$sid" 'if . == null then "page did not answer" elif ($sid != "" and (.href | endswith("/" + $sid))) then "pass" else "fail: " + .href end')
p_draft=$p
if [ "$navigate" = true ] && [ "$route" != pass ] && [ "$p" != null ]; then
  # Settings opens over the sidebar; close it the way a user does before opening the thread.
  if echo "$p" | jq -e '.href | test("#/settings")' >/dev/null; then act settings-close-key >/dev/null; xdotool key Escape; sleep 1.5; fi
  open_thread "$stream" >/dev/null; p_draft=$(page)
fi
draftcheck=$(echo "$p_draft" | jq -r --arg d "$draft" --arg sid "$sid" 'if . == null then "page did not answer" elif ($sid == "" or (.href | endswith("/" + $sid) | not)) then "not on the stream thread" elif .composer == $d then "pass" else "fail: " + (.composer // "no composer") end')
turn=$(jq -rn --argjson a "${s1:-null}" --argjson b "${s2:-null}" 'if $a == null or $b == null then "fail: no backend thread" elif ($b.status == "running" and $b.itemCount > $a.itemCount) then "pass" else "fail: \($b.status), items \($a.itemCount) -> \($b.itemCount)" end')
appr=$(jq -rn --argjson a "${a:-null}" --argjson p "$p" --arg t "$approval" 'if $a == null then "fail: no backend thread" elif ($a.waitingForInput != true) then "fail: \($a.status), waitingForInput \($a.waitingForInput)" elif $p == null then "pass (backend; page did not answer)" elif ($p.rows | any(startswith($t + ", Approval"))) then "pass" elif ($p.title == "Custom frontend unavailable") then "pass (backend; unavailable page)" else "fail: sidebar shows no approval" end')
result=$(jq -cn --arg at "$(now)" --arg tag "$tag" --arg label "$label" --arg route "$route" --arg draft "$draftcheck" --arg turn "$turn" --arg approval "$appr" \
  --argjson page "$p" --argjson stream "${s2:-null}" --argjson appr "${a:-null}" --arg navigated "$navigate" \
  '{at: $at, tag: $tag, label: $label, route: $route, draft: $draft, turn: $turn, approval: $approval, page: $page,
    backend: {stream: ($stream | if . then {status, itemCount} else null end), approval: ($appr | if . then {status, waitingForInput} else null end)}, navigated: ($navigated == "true")}')
echo "$result" | tee -a /evidence/logs/state-checks.jsonl
if [ "$require" = true ]; then
  echo "$result" | jq -e '[.route, .draft, .turn, .approval] | all(startswith("pass"))' >/dev/null || { echo "starting state incomplete" >&2; exit 1; }
fi
