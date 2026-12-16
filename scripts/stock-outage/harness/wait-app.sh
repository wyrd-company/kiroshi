#!/usr/bin/env bash
# Wait until the stock app is usable in the main window: wait-app.sh <tag> [timeout seconds]
# Ready means a positive DevTools check: the page is not Desktop's unavailable page, the sidebar
# lists at least one synthetic thread and the composer or settings view is present. Each read has
# an 8-second limit, so a page that stops answering ends in app-not-ready instead of stalling.
# Records app-ready or app-not-ready in actions.jsonl; the caller then runs check-state.sh.
. /harness/lib.sh
tag=$1; limit_ms=$(( ${2:-120} * 1000 )); start=$(date +%s%3N); unanswered=0; last=null
act wait-app-start "tag=$tag" >/dev/null
while :; do
  r=$(cdp_eval '({title: document.title, unavailable: document.title === "Custom frontend unavailable", rows: [...document.querySelectorAll("[aria-label]")].filter(e => /^Synthetic /.test(e.getAttribute("aria-label"))).length, composer: !!document.querySelector("[contenteditable=true]"), settings: location.hash.startsWith("#/settings"), devFrontend: !!document.querySelector("script[src*=\"@vite/client\"]")})' 2>/dev/null) || { unanswered=$((unanswered + 1)); r=; }
  [ -n "$r" ] && last=$r
  now_ms=$(date +%s%3N)
  if [ -n "$r" ] && [ "$(echo "$r" | jq -r '(.unavailable | not) and .rows > 0 and (.composer or .settings)')" = true ]; then
    act app-ready "tag=$tag" "waitedMs=$((now_ms - start))" "page=$r"; ensure_max; exit 0
  fi
  if [ $((now_ms - start)) -gt "$limit_ms" ]; then
    act app-not-ready "tag=$tag" "waitedMs=$((now_ms - start))" "unansweredReads=$unanswered" "last=$last"; exit 1
  fi
  sleep 0.25
done
