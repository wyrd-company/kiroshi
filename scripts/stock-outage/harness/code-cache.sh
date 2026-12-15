#!/usr/bin/env bash
# The code-cache intervention, logged step by step. Desktop must be stopped first (quit.sh).
#   code-cache.sh set-aside <name>   move the profile's Code Cache to ~/code-cache-<name>
#   code-cache.sh restore <name>     copy ~/code-cache-<name> back as the profile's Code Cache
#   code-cache.sh remove             delete the profile's Code Cache
set -euo pipefail
. /harness/lib.sh
cache="$HOME/.config/t3code-v2/Code Cache"
[ "$(desktop_count)" = 0 ] || { echo "stop Desktop first" >&2; exit 1; }
describe() { [ -d "$1" ] && echo "$(du -sb "$1" | cut -f1) bytes, $(find "$1" -type f | wc -l) files" || echo absent; }
case "$1" in
  set-aside) mv "$cache" "$HOME/code-cache-$2"; act code-cache-set-aside "kept=$HOME/code-cache-$2" "size=$(describe "$HOME/code-cache-$2")" "profileCache=$(describe "$cache")" ;;
  restore) rm -rf "$cache"; cp -a "$HOME/code-cache-$2" "$cache"; act code-cache-restored "from=$HOME/code-cache-$2" "profileCache=$(describe "$cache")" ;;
  remove) rm -rf "$cache"; act code-cache-removed "profileCache=$(describe "$cache")" ;;
  *) echo "usage: code-cache.sh set-aside <name> | restore <name> | remove" >&2; exit 2 ;;
esac
