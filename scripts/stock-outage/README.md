# Stock Desktop outage observation

This folder reproduces the live runs behind the `document-reloads`, `offline-during-session`, `native-recovery` and `dev-frontend-code-cache` findings in the [whole-app traffic study](../../docs/spikes/whole-app-traffic.yml). It drives the official T3 Code Desktop v0.1.16 installer and the stock signed development URL from `vp run dev:web` at the same tag. Nothing in Desktop, the server or the web app is patched.

Everything runs in one disposable Docker container with its own X display, network namespace, Desktop profile, frontend signing key and backend. The host's Desktop, `~/.t3` and credentials are never read or written. The provider is the stock `Replay (dev)` ACP agent from the same checkout, so no paid model or account is used.

## Prepare

On a Docker host, with Node.js 22 or later:

```sh
scripts/stock-outage/prepare.sh /tmp/outage-run
```

The script downloads `T3-Code-0.1.16-amd64.deb`, `latest-linux.yml` and the release metadata, and stops before anything is installed unless [`verify-installer.mjs`](verify-installer.mjs) accepts the installer. The check requires the exact release asset name, a local SHA-256 equal to GitHub's asset digest, and a local SHA-512 and byte count equal to the file's entry in the release's update manifest, whose version must be the release's. The release's `SHA256SUMS` lists only the `t3-*` server archives, so it cannot verify a Desktop installer. This is release-file integrity, not a publisher signature. `node --test scripts/` covers the refusals.

Then it fetches the tag, checks that it resolves to `64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`, builds the image, starts the container `kiroshi-outage31` with this folder's `harness/` mounted read-only at `/harness`, and installs the checkout's dependencies at `nice -n 10`.

## Run

All commands below run inside the container: `docker exec kiroshi-outage31 <command>`. Every script prints the UTC time of the action it takes. Screenshots go to `/evidence/shots`, observations to `/evidence/logs/*.jsonl`.

| Step | Commands |
| --- | --- |
| Display and Desktop | `/harness/start-display.sh`, then `T3_EXTRA_ARGS=--remote-debugging-port=9222 /harness/start-desktop.sh` (`T3CODE_DISABLE_AUTO_UPDATE=1` is always set), `/harness/ui.sh max`, `/harness/watch.sh start` |
| First run | `/harness/ui.sh clicktext "Skip for now"`, `/harness/ui.sh clicktext "Start without an agent"`, `/harness/setup-profile.sh` (synthetic git project and the `Replay (dev)` provider in `settings.json`), `t3 project add ~/project` |
| Starting state | `/harness/make-approval.sh A` (Write approval in Supervised mode, left pending), `/harness/make-stream.sh B0` (Long stream, about 18 minutes, plus the unsent draft `Unsent draft B0 keep me`) |
| Observe | `/harness/probe.sh <tag>` records route, title, composer text, sidebar thread states, last streamed step, backend and Vite status. `/harness/backend-threads.sh <tag>` records the backend's own thread states through the bundled `t3` CLI. `/harness/shot.sh <name>` takes a screenshot. |
| View menu | `/harness/menu.sh <n> <shot>` opens View with the keyboard, screenshots the open menu and activates item `n`: 0 Reload, 1 Force Reload, 3 Use Custom Frontend…, 4 Restore Bundled Frontend (only while a custom source is saved) |
| Signed dev URL | `/harness/vite.sh start <log>` runs `vp run dev:web` at nice 10 and waits for port 5733. `/harness/menu.sh 3 picker`, type `http://127.0.0.1:5733`, press Return. Compare the fingerprint printed in the Vite log with the one derived from `publicKey` in `~/.t3/userdata/desktop-settings.json`; Desktop shows no fingerprint prompt for a loopback address. |
| Outage | `/harness/vite.sh stop` sends SIGINT to the dev server's process group, like Ctrl+C in its terminal, and confirms that only the frontend service stopped |
| Restart | `/harness/vite.sh start <log>` from the same checkout, port and key directory, then `/harness/wait-visual.sh <tag>` times the return of the app's sidebar from screenshots alone |
| Return paths | `/harness/ui.sh clicktext "Use bundled frontend"` on the unavailable page, `/harness/menu.sh 4 <shot>`, or `/harness/quit.sh` (File → Quit, then the window's close button if needed) |

Trials, in order: bundled Reload and Force Reload; switch to the signed URL; stop the service and use the loaded window, ending with a first visit to Settings; Reload during an outage, then restart; Force Reload during an outage, then restart; then outage, Reload and each return path in turn. Recreate the starting state between trials with a new `make-stream.sh` label or by reusing a stream that is still running.

`cdp.mjs` only reads: page state, element positions for `ui.sh`, and a passive event log. All input goes through `xdotool`. When the page stops answering DevTools, `cdp-renderer-check.mjs` shows which calls still return. Launch Desktop without `T3_EXTRA_ARGS` to rule DevTools out.

## Known environment effects

- The container runs with `--security-opt seccomp=unconfined`. Under Docker's default profile Chromium cannot create a user namespace, falls back to the `.deb`'s setuid sandbox, and fails to start with `LaunchProcess: failed to execvp: /opt/T3`, because the install path contains spaces.
- Vite dev mode serves several hundred separate modules, so a load takes 10–35 seconds here. A production build served by a signing service will differ.
- Removing `~/.config/t3code-v2/Code Cache` with Desktop stopped clears the dev-frontend startup hang described in the traffic study. Keep a copy first if you want to reproduce it.

## Clean up

```sh
docker rm -f kiroshi-outage31
docker image rm kiroshi-outage31:0.1.16
rm -rf /tmp/outage-run
```
