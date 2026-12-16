#!/usr/bin/env bash
# Backend view of the synthetic threads, independent of any frontend: backend-threads.sh <tag>
export PATH=$HOME/.local/bin:$PATH
t3 thread list --project "$HOME/project" --json 2>&1 | jq -c --arg tag "$1" --arg at "$(date -u +%FT%T.%3NZ)" \
  '{tag:$tag, at:$at, threads: [ .[] | {title, status, waitingForInput, itemCount} ]}' | tee -a /evidence/logs/backend-threads.jsonl
