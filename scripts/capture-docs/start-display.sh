#!/bin/bash
# The container's display, session bus and keyring. Desktop keeps the Kiroshi session in the keyring.
set -eu
# Containers on the host's network share its X sockets, so each run takes a display of its own.
export DISPLAY=:$((100 + RANDOM % 900))
Xvfb "$DISPLAY" -screen 0 1920x1000x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 100); do xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
mkdir -p ~/.local/share/keyrings
printf '[keyring]\ndisplay-name=Default keyring\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n' >~/.local/share/keyrings/Default_keyring.keyring
printf 'Default_keyring' >~/.local/share/keyrings/default
eval "$(gnome-keyring-daemon --start --components=secrets)"
printf 'export DISPLAY=%q DBUS_SESSION_BUS_ADDRESS=%q GNOME_KEYRING_CONTROL=%q\n' "$DISPLAY" "$DBUS_SESSION_BUS_ADDRESS" "${GNOME_KEYRING_CONTROL:-}" >/tmp/session.env
openbox >/tmp/openbox.log 2>&1 &
touch /tmp/ready
exec sleep infinity
