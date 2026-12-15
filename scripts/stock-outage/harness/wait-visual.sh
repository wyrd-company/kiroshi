#!/usr/bin/env bash
# Watch the screen (no DevTools calls) until the app's sidebar is drawn: wait-visual.sh <tag> [timeout seconds]
# Keeps one screenshot per second under /evidence/frames/<tag>/ so the timing can be checked by eye.
export DISPLAY=:99
tag=$1; limit_ms=$(( ${2:-120} * 1000 )); start=$(date +%s%3N); dir=/evidence/frames/$tag
mkdir -p "$dir"
while :; do
  now=$(date +%s%3N); f="$dir/$(printf '%06d' $((now - start))).png"
  import -window root "$f"
  m=$(convert "$f" -crop 200x700+0+90 -colorspace gray -format '%[fx:mean]' info:)
  if awk -v m="$m" 'BEGIN { exit !(m < 0.98) }'; then
    echo "{\"tag\":\"$tag\",\"sidebarDrawnAt\":\"$(date -u +%FT%T.%3NZ)\",\"waitedMs\":$((now - start)),\"frame\":\"$f\"}" | tee -a /evidence/logs/recovery.jsonl; exit 0
  fi
  if [ $((now - start)) -gt "$limit_ms" ]; then echo "{\"tag\":\"$tag\",\"timeoutMs\":$limit_ms,\"lastMean\":$m,\"frame\":\"$f\"}" | tee -a /evidence/logs/recovery.jsonl; exit 1; fi
  sleep 0.7
done
