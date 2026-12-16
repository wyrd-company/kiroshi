# Stock Desktop outage observation

This folder reproduces the live runs behind the `document-reloads`, `offline-during-session`, `offline-at-startup`, `native-recovery` and `dev-frontend-code-cache` findings in the [whole-app traffic study](../../docs/spikes/whole-app-traffic.yml). It drives the official T3 Code Desktop v0.1.16 installer and the stock signed development URL from `vp run dev:web` at the same tag. Nothing in Desktop, the server or the web app is patched.

Each run uses one disposable Docker image and container, named for that run, with its own X display, network namespace, Desktop profile, frontend signing key and backend. The host's Desktop, `~/.t3` and credentials are never read or written. The provider is the stock `Replay (dev)` ACP agent from the same checkout, so no paid model or account is used.

## Prepare

On a Docker host with Node.js 22 or later, from the repository root, as UID 1000:

```sh
scratch=$(mktemp -d /tmp/outage.XXXXXX)
scripts/stock-outage/prepare.sh "$scratch/run"
. "$scratch/run/run.env"     # CONTAINER, IMAGE, IMAGE_ID and SCRATCH for this run
```

[`baseline.json`](baseline.json) pins the tag, its commit, and the installer's name, size, SHA-256 and SHA-512. `prepare.sh` downloads the installer, `latest-linux.yml` and the GitHub release record for that tag, and stops before anything is installed unless [`verify-installer.mjs`](verify-installer.mjs) finds all of the following:

- the file equals the baseline;
- the release is the pinned tag and serves both files from that tag's download path;
- GitHub's asset digest and size match the file;
- the manifest entry's SHA-512 and size match the file, and its version is the baseline's.

A replacement that today's records describe consistently is still refused. `prepare.sh` also stops unless the tag resolves to the pinned commit upstream and in the checkout. `--verify-only` runs both checks and stops before building. The release's `SHA256SUMS` lists only the `t3-*` server archives, so it cannot verify a Desktop installer. This is release-file integrity, not a publisher signature. `node --test scripts/` covers every refusal.

The image runs as user `tester`, UID 1000. `prepare.sh` creates the scratch directory as the caller and bind-mounts two of its directories read-write: the checkout at `/work/t3code`, where `vp i` installs dependencies, and the evidence directory at `/evidence`. It also mounts this folder's `harness/` read-only at `/harness`. The container user must be able to write both read-write mounts, so the supported host user is UID 1000, the default first user on Ubuntu and in this workspace's dev containers. `prepare.sh` stops at once under any other UID. A UID 1001 container cannot create files in a UID 1000 directory with mode 0755 or 0700. Other UIDs are not supported.

The run's image and container are named `kiroshi-outage-<UTC time>-<random>`. `prepare.sh` refuses an existing container name, and `scripts/stock-outage/teardown.sh "$scratch/run"` removes only the container and image ID recorded in `run.env`, then the scratch directory.

## Run

Run each trial from the host. `docker exec` takes environment variables with `-e`; the trials set `T3_EXTRA_ARGS` themselves where they launch Desktop.

```sh
x() { docker exec "$CONTAINER" "$@"; }
x /harness/trials.sh first-run
x /harness/trials.sh bundled-reload B1
x /harness/trials.sh bundled-quit Q0
x /harness/trials.sh switch-signed W1
x /harness/trials.sh outage-window O1
x /harness/trials.sh outage-reload R1 0      # View → Reload
x /harness/trials.sh outage-reload F1 1      # View → Force Reload
x /harness/trials.sh return-bundled U1 use-bundled
x /harness/trials.sh return-bundled V1 restore
x /harness/trials.sh quit-signed Q2
x /harness/trials.sh clear-cache-relaunch V2 # quit, remove the code cache, relaunch on the saved source
x /harness/trials.sh return-bundled V2 restore
node scripts/stock-outage/timeline.mjs "$SCRATCH/evidence"
```

| Trial | Setup | Action | Checked after |
| --- | --- | --- | --- |
| `first-run` | Fresh profile | Launch Desktop, skip sign-in, start without an agent, register `Replay (dev)`, add `~/project` with Desktop's own `~/.local/bin/t3` | — |
| `bundled-reload` | `state.sh B1` | View → Reload, then View → Force Reload | Four items after each, and the approval card |
| `bundled-quit` | `state.sh Q0` | File → Quit, relaunch | Four items, reading the draft after opening the stream thread |
| `switch-signed` | `state.sh W1` on the bundled frontend | Start the dev server, View → Use Custom Frontend…, enter the URL | Fingerprint from Desktop's saved key against the Vite log; four items on the signed frontend |
| `outage-window` | A separate approval `O1-X`, then `state.sh O1` | Stop the dev server. Type more draft, approve `O1-X`, start a new thread, open Settings, Try again, restart the dev server | Four items before Settings, on the unavailable page (backend), and after the restart |
| `outage-reload` | `state.sh R1` or `F1` | Stop the dev server, Reload or Force Reload, restart | Four items on the unavailable page (backend) and after the restart; View menu on the unavailable page |
| `return-bundled` | `state.sh U1` or `V1` | Stop, Reload, then Use bundled frontend or View → Restore Bundled Frontend; then start the server and reselect | Four items on the bundled frontend, the saved source, the picker's prefill, four items after the reselect |
| `quit-signed` | `state.sh Q2` | Stop, Reload, File → Quit, relaunch with the server down, start the server, wait 20 s, reselect | Frontend and saved source at relaunch, View menu, four items, frontend 20 s after the server returns, four items after the reselect |

`clear-cache-relaunch` is the setup recorded before V2, at 20:56:47–20:57:00 UTC in the second run, where the same steps ran by hand:

1. A note in the action log.
2. File → Quit with `quit.sh`.
3. `code-cache.sh remove` with Desktop stopped.
4. A relaunch with DevTools, which opened the saved signed source.
5. `wait-app.sh V2-pre-relaunch`.

The subcommand also records which frontend loaded and the saved source. V2 then repeats the Restore trial so that its reselect step does not start from the code cache that hung V1's reselect. Run them in this order, after Q2, to reproduce V2's 13.4-second reselect under the recorded cache condition.

Every trial creates its own pending approval and running stream with an unsent draft, so each starts from an equivalent state. `state.sh <label>` builds them through the UI. It waits for the `Replay (dev)` scenarios to appear in the model picker, sets Supervised for the approval, and finishes with `check-state.sh --require`, which stops the trial unless all four items hold:

- **route**: the window shows the stream thread.
- **draft**: its composer holds `Unsent draft <label> keep me`.
- **turn**: the backend, read through the `t3` CLI, reports the stream running, and its item count grows over 3 seconds.
- **approval**: the backend reports the approval thread waiting for input, and the sidebar marks it.

Quits cancel pending approvals, so every trial that quits has its own approval.

### Records

- `logs/actions.jsonl` has every user action and every start or end event, each timed immediately before or after the step it names.
- `logs/state-checks.jsonl` has each four-item check with its page and backend evidence.
- `logs/cdp-events.jsonl` has the page's navigations, document requests and responses, observed through DevTools. DevTools is otherwise used only to read page state and element positions and to scroll a sidebar row into view; every click and key press goes through `xdotool`.
- `shots/` has the screenshots named in the actions log.
- `timeline.mjs` computes each interval from a named start event to the end event that actually followed it in those records. A readiness wait that timed out appears as `app-not-ready`, and a missing end event is reported as missing instead of estimated. `node --test scripts/` covers both.

`timeline.mjs` stops each search at the next initiating action (a click, key press, picker confirmation, Vite start or stop, launch, quit or cache step), so one action's result is never credited to another. A Try again that stays on the unavailable page is reported with its recorded `after-try-again` title.

`wait-app.sh` reports `app-ready` only after a positive DevTools check: not the unavailable page, synthetic threads in the sidebar, and a composer or Settings view. Each read has an 8-second limit, so an unresponsive page ends in `app-not-ready`. It is a DOM check, not a visual one: in the second run, four frames captured about half a second after a positive check still showed the startup logo. `wait-visual.sh` is a screen-only aid for runs without DevTools. It reports only a candidate frame, requires a successful capture with text in the sidebar header, and keeps every frame for checking by eye.

### When a load hangs

If `wait-app.sh` ends in `app-not-ready` on a development-frontend load, run `x /harness/trials.sh hang <label>`. It records the hang and the renderer's DevTools responses, then quits. It then performs the code-cache intervention with Desktop stopped, relaunching and checking readiness after each step:

1. Set the profile's `Code Cache` aside.
2. Copy it back.
3. Remove it.

Each step is logged with the cache's size and file count. Continue with the next trial afterwards; `trials.sh reselect <label>` finishes a trial that stopped before its reselect step.

## Known environment effects

- The container runs with `--security-opt seccomp=unconfined`. Under Docker's default profile, Chromium cannot create a user namespace and falls back to the `.deb`'s setuid sandbox. That fails to start with `LaunchProcess: failed to execvp: /opt/T3`, because the install path contains spaces.
- Vite dev mode serves several hundred separate modules, so a development-frontend load takes 10–30 seconds here. A production build served by a signing service will differ.
- Each trial's stream runs for about 18 minutes, so later trials share the backend with earlier streams. Older rows push later threads below the sidebar's fold; the harness scrolls rows into view before clicking.

## Clean up

```sh
scripts/stock-outage/teardown.sh "$scratch/run" && rmdir "$scratch"
```
