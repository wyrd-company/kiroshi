#!/bin/bash
# Prepares a signed-check container: a virtual display, a window manager, an unlocked keyring, sound
# and speech services with a synthetic microphone, the DevTools relay, the synthetic projects, a
# second unmodified server paired later from Desktop, a page for the browser preview and the stock
# Replay agent for Desktop's own server. It does not
# start Desktop; desktop.sh does, so a check can quit and relaunch it on the same profile.
#
# Mounts: /fixtures (synthetic files, read-only), /opt/node (Node.js for the Replay agent and the
# preview page, read-only), /work/t3code (the build's upstream checkout, for the Replay agent,
# read-only) and, for a private HTTPS service, /ca/ca.pem (the synthetic certificate authority).
set -eu
export DISPLAY=:99
Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 100); do xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
printf 'export DBUS_SESSION_BUS_ADDRESS=%q\n' "$DBUS_SESSION_BUS_ADDRESS" >/tmp/session.env
mkdir -p /home/t3/.local/share/keyrings
if [ ! -f /home/t3/.local/share/keyrings/default ]; then
  printf '[keyring]\ndisplay-name=Default keyring\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n' \
    > /home/t3/.local/share/keyrings/Default_keyring.keyring
  printf 'Default_keyring' > /home/t3/.local/share/keyrings/default
fi
eval "$(gnome-keyring-daemon --start --components=secrets)"
printf 'export GNOME_KEYRING_CONTROL=%q\n' "${GNOME_KEYRING_CONTROL:-}" >>/tmp/session.env
openbox >/tmp/openbox.log 2>&1 &

# A Linux desktop's sound and speech services. PulseAudio's null sink "speakers" takes playback, and
# the monitor of the null sink "microphone" is the default input, fed in a loop with synthetic
# speech, so voice input hears words. speech-dispatcher gives Chromium its espeak-ng voices.
export XDG_RUNTIME_DIR=/tmp/runtime-t3
mkdir -p -m 0700 "$XDG_RUNTIME_DIR"
printf 'export XDG_RUNTIME_DIR=%q\n' "$XDG_RUNTIME_DIR" >>/tmp/session.env
pulseaudio --start --exit-idle-time=-1 >/tmp/pulseaudio.log 2>&1
for _ in $(seq 50); do pactl info >/dev/null 2>&1 && break; sleep 0.2; done
pactl load-module module-null-sink sink_name=speakers sink_properties=device.description=Speakers >/dev/null
pactl load-module module-null-sink sink_name=microphone sink_properties=device.description=Microphone >/dev/null
# Chromium lists no monitor sources as microphones; a remapped source is an ordinary input.
pactl load-module module-remap-source master=microphone.monitor source_name=virtmic source_properties=device.description=VirtualMicrophone >/dev/null
pactl set-default-sink speakers
pactl set-default-source virtmic
espeak-ng -w /tmp/synthetic-voice.wav "Synthetic voice input for Kiroshi. The quick check passes." 2>/dev/null
( while true; do paplay --device=microphone /tmp/synthetic-voice.wav; sleep 1; done ) >/dev/null 2>&1 &
speech-dispatcher -d >/tmp/speech-dispatcher.log 2>&1 || true
socat TCP-LISTEN:9223,fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:9222 >/tmp/socat.log 2>&1 &

# A private service's certificate authority, trusted in this profile's NSS database as a user
# trusts a team's authority. Chromium, and so Desktop, reads trust from it.
if [ -f /ca/ca.pem ]; then
  mkdir -p /home/t3/.pki/nssdb
  certutil -d sql:/home/t3/.pki/nssdb -N --empty-password
  certutil -d sql:/home/t3/.pki/nssdb -A -t "C,," -n "Kiroshi synthetic CA" -i /ca/ca.pem
fi

git_commit() { git -c user.name=Synthetic -c user.email=synthetic@example.invalid "$@"; }

# The project the checks work in: source, a table, documents, images, a database and a diagram,
# committed, then one uncommitted change for the diff and Git checks.
project=/home/t3/project
if [ ! -d "$project/.git" ]; then
  mkdir -p "$project"
  cp -R /fixtures/project/. "$project/"
  git -C "$project" init -q -b main
  git_commit -C "$project" add -A
  git_commit -C "$project" commit -q -m "Synthetic start"
  printf 'export const farewell = "goodbye";\n' >>"$project/src/greeting.ts"
fi

# A second unmodified server, paired from Desktop as a remote environment.
mkdir -p /home/t3/remote-sandbox /home/t3/remote-env
if [ ! -d /home/t3/remote-sandbox/.git ]; then
  printf '# Remote sandbox\n' >/home/t3/remote-sandbox/README.md
  git -C /home/t3/remote-sandbox init -q -b main
  git_commit -C /home/t3/remote-sandbox add README.md
  git_commit -C /home/t3/remote-sandbox commit -q -m "Add remote sandbox"
fi
/opt/t3-server/t3 serve --port 3790 --host 127.0.0.1 --base-dir /home/t3/remote-env --no-browser \
  /home/t3/remote-sandbox >/tmp/remote-server.log 2>&1 &
( for _ in $(seq 120); do grep -q "Pairing URL" /tmp/remote-server.log && break; sleep 0.5; done
  /opt/t3-server/t3 environment name --base-dir /home/t3/remote-env synthetic-remote >/tmp/remote-project.log 2>&1
  /opt/t3-server/t3 project add --base-dir /home/t3/remote-env /home/t3/remote-sandbox >>/tmp/remote-project.log 2>&1 ) &

# The page the browser preview opens; each request is logged.
mkdir -p /home/t3/preview
printf '<!doctype html><title>Synthetic preview</title><h1 id="synthetic-preview">Synthetic preview page</h1>\n' >/home/t3/preview/index.html
/opt/node/bin/node -e 'const fs = require("node:fs"); require("node:http").createServer((q, r) => { fs.appendFileSync("/home/t3/preview/requests.log", `${q.url}\n`); r.end(fs.readFileSync("/home/t3/preview/index.html")); }).listen(8000, "127.0.0.1")' &

# The stock Replay agent for Desktop's own server, so turns and approvals need no account. A second
# instance runs an unchanged copy of the agent beside a synthetic transcript whose reply has a
# formula, for read aloud's math speech.
mkdir -p /home/t3/.t3/userdata /home/t3/replay-math/dev-replay
cp /work/t3code/apps/server/scripts/dev-replay-agent.ts /home/t3/replay-math/
cp /fixtures/replay-math/dev-replay/showcase_transcript.ndjson /home/t3/replay-math/dev-replay/
if [ ! -f /home/t3/.t3/userdata/settings.json ]; then
  cat >/home/t3/.t3/userdata/settings.json <<JSON
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry",
  "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}},
  "devReplayMath": {"displayName": "Replay math (synthetic)", "driver": "acpRegistry",
  "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/home/t3/replay-math/dev-replay-agent.ts"]}}}}
JSON
fi
echo "signed-check container ready"
touch /tmp/ready
exec sleep infinity
