#!/usr/bin/env bash
# Quit Desktop the way a user does: File → Quit, then the window's close button if it is still open.
. /harness/lib.sh
/harness/ui.sh focus >/dev/null 2>&1
xdotool key alt; sleep 0.6; xdotool key --delay 150 Down Right; sleep 0.4; xdotool key Down; sleep 0.3
act quit-file-menu >/dev/null; xdotool key Return
echo "file-quit $(date -u +%FT%T.%3NZ)"
for _ in $(seq 40); do [ "$(pgrep -c -x t3code)" = 0 ] && break; sleep 0.25; done
if [ "$(pgrep -c -x t3code)" != 0 ]; then
  act quit-close-button >/dev/null; xdotool mousemove 1417 26 click 1; echo "close button $(date -u +%FT%T.%3NZ)"
  for _ in $(seq 40); do [ "$(pgrep -c -x t3code)" = 0 ] && break; sleep 0.25; done
fi
left=$(pgrep -c -x t3code)
act "$([ "$left" = 0 ] && echo desktop-exited || echo desktop-still-running)" "processes=$left" >/dev/null
echo "desktop processes left: $left at $(date -u +%FT%T.%3NZ)"
