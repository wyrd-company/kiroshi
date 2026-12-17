#!/bin/bash
# Prepares the capture-sounds trial's container: a disposable headless Wayland desktop (the sway
# compositor on its headless backend) with a session bus, PipeWire and the wlroots screen-capture
# portal, all scoped to this container's session, PulseAudio for playback, an unlocked keyring, the
# DevTools relay, a small synthetic project and the stock Replay agent. Nothing here reaches the
# host's display, capture or permissions. It does not start Desktop; desktop.sh does.
#
# Mounts: /opt/node (Node.js for the Replay agent, read-only) and /work/t3code (the build's
# upstream checkout, for the Replay agent, read-only).
set -eu
export XDG_RUNTIME_DIR=/tmp/runtime-t3
mkdir -p -m 0700 "$XDG_RUNTIME_DIR"
eval "$(dbus-launch --sh-syntax)"
{
  printf 'export DBUS_SESSION_BUS_ADDRESS=%q\n' "$DBUS_SESSION_BUS_ADDRESS"
  printf 'export XDG_RUNTIME_DIR=%q\n' "$XDG_RUNTIME_DIR"
} >/tmp/session.env
mkdir -p /home/t3/.local/share/keyrings
if [ ! -f /home/t3/.local/share/keyrings/default ]; then
  printf '[keyring]\ndisplay-name=Default keyring\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n' \
    > /home/t3/.local/share/keyrings/Default_keyring.keyring
  printf 'Default_keyring' > /home/t3/.local/share/keyrings/default
fi
eval "$(gnome-keyring-daemon --start --components=secrets)"
printf 'export GNOME_KEYRING_CONTROL=%q\n' "${GNOME_KEYRING_CONTROL:-}" >>/tmp/session.env

# Sound: PulseAudio with a null sink for playback, as in the main check's container.
pulseaudio --start --exit-idle-time=-1 >/tmp/pulseaudio.log 2>&1
for _ in $(seq 50); do pactl info >/dev/null 2>&1 && break; sleep 0.2; done
pactl load-module module-null-sink sink_name=speakers sink_properties=device.description=Speakers >/dev/null
pactl set-default-sink speakers

# PipeWire carries the portal's screen stream.
pipewire >/tmp/pipewire.log 2>&1 &
for _ in $(seq 50); do [ -S "$XDG_RUNTIME_DIR/pipewire-0" ] && break; sleep 0.2; done
wireplumber >/tmp/wireplumber.log 2>&1 &

# The compositor: one headless output, no input devices, software rendering.
mkdir -p /home/t3/.config/sway
printf 'output HEADLESS-1 resolution 1440x900 position 0 0\ndefault_border none\nfocus_follows_mouse no\n' >/home/t3/.config/sway/config
WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman sway >/tmp/sway.log 2>&1 &
for _ in $(seq 100); do ls "$XDG_RUNTIME_DIR"/wayland-* >/dev/null 2>&1 && break; sleep 0.1; done
display=$(basename "$(ls "$XDG_RUNTIME_DIR"/wayland-? | head -1)")
socket=$(ls "$XDG_RUNTIME_DIR"/sway-ipc.*.sock | head -1)
{
  printf 'export WAYLAND_DISPLAY=%q\n' "$display"
  printf 'export SWAYSOCK=%q\n' "$socket"
  printf 'export XDG_CURRENT_DESKTOP=sway\nexport XDG_SESSION_TYPE=wayland\n'
} >>/tmp/session.env
. /tmp/session.env

# The screen-capture portal, answering for this session only: it shares the headless output
# without asking, because no one is at this display to choose.
mkdir -p /home/t3/.config/xdg-desktop-portal-wlr /home/t3/.config/xdg-desktop-portal
printf '[screencast]\nchooser_type=none\noutput_name=HEADLESS-1\n' >/home/t3/.config/xdg-desktop-portal-wlr/config
printf '[preferred]\ndefault=wlr;gtk\n' >/home/t3/.config/xdg-desktop-portal/sway-portals.conf
dbus-update-activation-environment WAYLAND_DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_RUNTIME_DIR SWAYSOCK
/usr/libexec/xdg-desktop-portal-wlr -r >/tmp/portal-wlr.log 2>&1 &
/usr/libexec/xdg-desktop-portal-gtk -r >/tmp/portal-gtk.log 2>&1 &
/usr/libexec/xdg-desktop-portal -r >/tmp/portal.log 2>&1 &
socat TCP-LISTEN:9223,fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:9222 >/tmp/socat.log 2>&1 &

git_commit() { git -c user.name=Synthetic -c user.email=synthetic@example.invalid "$@"; }
project=/home/t3/project
if [ ! -d "$project/.git" ]; then
  mkdir -p "$project"
  printf '# Synthetic project\n\nNo real data. Used by the Kiroshi capture-sounds trial.\n' >"$project/README.md"
  git -C "$project" init -q -b main
  git_commit -C "$project" add -A
  git_commit -C "$project" commit -q -m "Synthetic start"
fi
mkdir -p /home/t3/.t3/userdata
if [ ! -f /home/t3/.t3/userdata/settings.json ]; then
  cat >/home/t3/.t3/userdata/settings.json <<JSON
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry",
  "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON
fi
echo "wayland trial container ready on $WAYLAND_DISPLAY"
touch /tmp/ready
exec sleep infinity
