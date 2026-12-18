#!/bin/bash
# Starts a virtual display, a window manager and unmodified T3 Code Desktop with a fresh profile.
# The only added Desktop flag is the remote debugging port the check drives the window through.
set -eu
export DISPLAY=:99
Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
for _ in $(seq 100); do xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
# An unlocked Secret Service, as a signed-in Linux desktop provides. The default keyring is a
# plain keyring in the disposable profile, so nothing prompts for a password.
mkdir -p /home/t3/.local/share/keyrings
if [ ! -f /home/t3/.local/share/keyrings/default ]; then
  printf '[keyring]\ndisplay-name=Default keyring\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n' \
    > /home/t3/.local/share/keyrings/Default_keyring.keyring
  printf 'Default_keyring' > /home/t3/.local/share/keyrings/default
fi
eval "$(gnome-keyring-daemon --start --components=secrets)"
export GNOME_KEYRING_CONTROL
openbox >/tmp/openbox.log 2>&1 &
socat TCP-LISTEN:9223,fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:9222 >/tmp/socat.log 2>&1 &
mkdir -p /home/t3/projects/synthetic-notes
cd /home/t3/projects/synthetic-notes
if [ ! -d .git ]; then
  git init -q -b main
  printf '# Synthetic notes\n\nA synthetic project for checking the stock reference.\n' > README.md
  git -c user.name=Synthetic -c user.email=synthetic@example.invalid add README.md
  git -c user.name=Synthetic -c user.email=synthetic@example.invalid commit -q -m "Add synthetic notes"
fi
# A second unmodified v0.1.16 server, paired from Desktop as a remote environment.
mkdir -p /home/t3/projects/remote-sandbox /home/t3/remote-env
cd /home/t3/projects/remote-sandbox
if [ ! -d .git ]; then
  git init -q -b main
  printf '# Remote sandbox\n' > README.md
  git -c user.name=Synthetic -c user.email=synthetic@example.invalid add README.md
  git -c user.name=Synthetic -c user.email=synthetic@example.invalid commit -q -m "Add remote sandbox"
fi
/opt/t3-server/t3 serve --port 3790 --host 127.0.0.1 --base-dir /home/t3/remote-env --no-browser \
  /home/t3/projects/remote-sandbox >/tmp/remote-server.log 2>&1 &
( for _ in $(seq 120); do grep -q "Pairing URL" /tmp/remote-server.log && break; sleep 0.5; done
  /opt/t3-server/t3 environment name --base-dir /home/t3/remote-env synthetic-remote >/tmp/remote-project.log 2>&1
  /opt/t3-server/t3 project add --base-dir /home/t3/remote-env /home/t3/projects/remote-sandbox >>/tmp/remote-project.log 2>&1 ) &
cd /home/t3
T3CODE_DISABLE_AUTO_UPDATE=1 /opt/t3code-desktop/AppRun --remote-debugging-port=9222 >/tmp/desktop.log 2>&1 &
echo "desktop pid $!"
wait
