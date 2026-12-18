#!/usr/bin/env bash
# Capture the whole private display: shot.sh <name>. Prints the file and UTC time.
set -euo pipefail
. /harness/lib.sh
f="/evidence/shots/$1.png"
import -window root "$f"
act screenshot "file=$1.png" >/dev/null
echo "$f $(date -u +%FT%T.%3NZ)"
