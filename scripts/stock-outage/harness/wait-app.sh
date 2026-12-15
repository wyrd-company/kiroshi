#!/usr/bin/env bash
# Poll the window until the stock app shows its thread rows again: wait-app.sh <tag> [timeout seconds]
tag=$1; limit_ms=$(( ${2:-120} * 1000 )); start=$(date +%s%3N)
while :; do
  r=$(node /harness/cdp.mjs eval '({title: document.title, rows: [...document.querySelectorAll("[aria-label]")].filter(e => /^Synthetic /.test(e.getAttribute("aria-label"))).length})' t3code://app 2>/dev/null)
  rows=$(echo "$r" | jq -r '.rows // 0' 2>/dev/null)
  now=$(date +%s%3N)
  if [ "${rows:-0}" -gt 0 ]; then
    echo "{\"tag\":\"$tag\",\"appRenderedAt\":\"$(date -u +%FT%T.%3NZ)\",\"waitedMs\":$((now - start))}" | tee -a /evidence/logs/recovery.jsonl; exit 0
  fi
  if [ $((now - start)) -gt "$limit_ms" ]; then echo "{\"tag\":\"$tag\",\"timeoutMs\":$limit_ms,\"last\":${r:-null}}" | tee -a /evidence/logs/recovery.jsonl; exit 1; fi
  sleep 0.25
done
