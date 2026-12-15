#!/usr/bin/env bash
# Screen-only timing aid, for runs without DevTools: wait-visual.sh <tag> [timeout seconds]
# Keeps a frame about every second in /evidence/frames/<tag>/ and records the first frame that
# looks like the app: a successful capture, a sidebar strip in the app's brightness range, and
# visible text in the sidebar header (a blank, gray or failed capture cannot pass). That is only a
# candidate; confirm it from the kept frames, and with wait-app.sh and check-state.sh when DevTools is on.
. /harness/lib.sh
tag=$1; limit_ms=$(( ${2:-120} * 1000 )); start=$(date +%s%3N); dir=/evidence/frames/$tag
mkdir -p "$dir"
act wait-visual-start "tag=$tag" >/dev/null
while :; do
  now_ms=$(date +%s%3N); f="$dir/$(printf '%06d' $((now_ms - start))).png"
  if import -window root "$f" 2>/dev/null && [ -s "$f" ]; then
    strip=$(convert "$f" -crop 200x700+0+90 -colorspace gray -format '%[fx:mean]' info: 2>/dev/null)
    header=$(convert "$f" -crop 120x30+10+10 -colorspace gray -format '%[fx:standard_deviation]' info: 2>/dev/null)
    if [[ $strip =~ ^[0-9.]+$ && $header =~ ^[0-9.]+$ ]] && awk -v s="$strip" -v h="$header" 'BEGIN { exit !(s > 0.90 && s < 0.98 && h > 0.015) }'; then
      act candidate-frame "tag=$tag" "waitedMs=$((now_ms - start))" "frame=$f" "strip=$strip" "headerContrast=$header"; exit 0
    fi
  fi
  if [ $((now_ms - start)) -gt "$limit_ms" ]; then act no-candidate-frame "tag=$tag" "waitedMs=$((now_ms - start))" "lastFrame=$f"; exit 1; fi
  sleep 0.7
done
