#!/usr/bin/env bash
# Choose a View menu item with the keyboard, screenshot the open menu, then activate it.
# menu.sh <downs after the first View item> <shot name>
# menu.sh peek <shot name> only opens View, takes the screenshot and closes the menu.
set -euo pipefail
. /harness/lib.sh
downs=$1 shot=$2
if [ "$downs" = peek ]; then
  /harness/ui.sh focus >/dev/null; xdotool key alt; sleep 0.6; xdotool key --delay 150 Down Down Down Right; sleep 0.6
  /harness/shot.sh "$shot"; xdotool key Escape Escape Escape; sleep 0.3; exit 0
fi
/harness/ui.sh focus >/dev/null
xdotool key alt; sleep 0.6
xdotool key --delay 150 Down Down Down Right; sleep 0.4
for _ in $(seq "$downs"); do xdotool key Down; sleep 0.15; done
sleep 0.4
/harness/shot.sh "$shot"
act menu-activate "viewItem=$downs" "shot=$shot" >/dev/null
xdotool key Return
echo "menu activated $(date -u +%FT%T.%3NZ)"
