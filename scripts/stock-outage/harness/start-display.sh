#!/usr/bin/env bash
# Start the container's private X display and window manager.
set -euo pipefail
export DISPLAY=:99
if ! xdpyinfo >/dev/null 2>&1; then
  nohup Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
  for _ in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
fi
pgrep -x openbox >/dev/null || nohup openbox >/tmp/openbox.log 2>&1 &
sleep 0.5
xdpyinfo | grep dimensions
