#!/bin/bash
# Starts or stops unmodified Desktop in a signed-check container, on the container's one profile.
#   desktop.sh launch [switch...]   start Desktop with updates off, the DevTools port the check
#                       reads and any further Chromium switches, which the check records
#   desktop.sh quit     quit the way a user does, with the window's close button, and wait for
#                       every process to end
#   desktop.sh kill     end every Desktop process at once, as a crash does
#   desktop.sh running  print the number of Desktop processes
set -u
export DISPLAY=:99
. /tmp/session.env
count() { pgrep -c -f /opt/t3code-desktop/ || true; }
case "${1:-}" in
  launch)
    [ "$(count)" = 0 ] || { echo "Desktop is already running" >&2; exit 1; }
    cd /home/t3
    shift
    T3CODE_DISABLE_AUTO_UPDATE=1 nohup /opt/t3code-desktop/AppRun --remote-debugging-port=9222 "$@" >>/tmp/desktop.log 2>&1 &
    echo "launched $(date -u +%FT%T.%3NZ)"
    ;;
  quit)
    # The window's close button quits Desktop on Linux. Ctrl+Q only arms Desktop's quit hold,
    # which needs a held key or a second press.
    window=$(xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1)
    if [ -n "$window" ]; then
      xdotool windowactivate --sync "$window" >/dev/null 2>&1
      eval "$(xdotool getwindowgeometry --shell "$window")"
      xdotool mousemove $((X + WIDTH - 23)) $((Y + 26)) click 1
    fi
    for _ in $(seq 80); do [ "$(count)" = 0 ] && break; sleep 0.25; done
    left=$(count)
    echo "quit; processes left: $left at $(date -u +%FT%T.%3NZ)"
    [ "$left" = 0 ]
    ;;
  kill)
    pkill -KILL -f /opt/t3code-desktop/ || true
    for _ in $(seq 40); do [ "$(count)" = 0 ] && break; sleep 0.25; done
    echo "killed; processes left: $(count)"
    ;;
  running) count ;;
  *) echo "usage: desktop.sh launch|quit|kill|running" >&2; exit 2 ;;
esac
