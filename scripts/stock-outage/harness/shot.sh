#!/usr/bin/env bash
# Capture the whole private display: shot.sh <name>. Prints the file and UTC time.
set -euo pipefail
export DISPLAY=:99
f="/evidence/shots/$1.png"
import -window root "$f"
echo "$f $(date -u +%FT%T.%3NZ)"
