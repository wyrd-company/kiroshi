# Signed Desktop check

This folder runs a Kiroshi build from the [Kiroshi service](../../packages/service/README.md) in unmodified T3 Code Desktop of the same release, the way a user meets it. It proves the same-release parts of the [release routine](../../docs/technical-designs/release-routine.yml)'s `transition-check`, the service's trust rules and what a loaded window does while the service is unreachable, as the [frontend transitions](../../docs/technical-designs/frontend-transitions.yml) design and the [retained asset assumption](../../docs/assumptions/retained-assets-survive-service-loss.yml) describe them. The cross-release parts (`version-mismatch`, `cross-version-promotion` and the cross-version `rollback`) need Desktops of two releases and have their own run, described in [Cross-release parts](#cross-release-parts).

## Prepare

You need Docker, Node.js 26.14.0 first on `PATH`, `openssl`, a checkout with no uncommitted changes and about 40 GB of disk. From one release input, build three outputs and verify the matching downloads, each into its own new directory:

```sh
node scripts/stock-reference.mjs desktop --input release-inputs/v0.1.16.json --out <downloads>
node scripts/stock-reference.mjs build --input release-inputs/v0.1.16.json --out <stock>
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json --out <kiroshi> --stock <stock>
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json \
  --change-set derivation/fixtures/combined-change-set.mjs --out <candidate>
```

The candidate is a second Kiroshi build of the same release input, a Kiroshi-only change, which the promotion parts promote over the known-good build and roll back. Build the [Desktop check image](../desktop-check/Dockerfile) from the verified downloads, as [Release inputs](../../release-inputs/README.md#check-the-reference-live-in-an-isolated-desktop) describes, then this folder's image on top of it. It adds the NSS tools a disposable profile uses to trust a synthetic certificate authority, the library the Node.js runtime of the stock Replay agent needs, and a Linux desktop's sound and speech services: PulseAudio, with a null sink for playback and a microphone fed with synthetic speech from espeak-ng, and speech-dispatcher, which gives Chromium its system voices:

```sh
docker build --build-arg DESKTOP_IMAGE=<desktop-check image> -t <signed-check image> scripts/signed-check
```

The repeated-stall part also needs the [packet filter helper](network/Dockerfile), which it runs in the Desktop container's network namespace with the `NET_ADMIN` capability alone, to block one Desktop session's connections to the service:

```sh
docker build -t <network image> scripts/signed-check/network
```

## Run

```sh
node scripts/signed-check/signed-check.mjs --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi> --stock <stock> --candidate <candidate> --downloads <downloads> \
  --image <signed-check image> --network-image <network image> --out <evidence> [--prefix <name>] \
  [--cdp-port <port>] [--cold-starts 5] [--stall-origins https,loopback] \
  [--wayland-evidence <capture-sounds trial>/results.json] [--final-acceptance]
```

It takes about two hours, including the stock speech model's one download of about 700 MB, which needs no account, licence prompt or key. Each part ends `passed`, `failed`, `blocked` when evidence it needs cannot be had here and no decision covers it, `pending-decision` when an outcome awaits the operator, or `deferred` when an operator decision moved its evidence to final acceptance. The run's result is the worst of its parts in that order. It exits 0 only when every part passed, 3 when the only shortfall is deferred evidence, and 1 otherwise.

[`decisions.mjs`](decisions.mjs) records the operator's decisions and the epic's rulings the check applies, each with the items it covers, and settles every part at the end of the run from what the part recorded. A part's own failures always stand. An item a decision accepts is raised only after the decision's conditions held, such as automatic recovery with the work intact; a recorded observation that breaks those conditions fails the part. Missing evidence or an outcome no decision names stays blocked or pending, so a new gap is never allowed silently. `--final-acceptance`, for the run on the exact integrated candidate, applies no deferral. `--wayland-evidence` gives the capture-sounds trial's results for the same build listing, which cover the capture sounds this X11 desktop cannot reach; without it, or for another build, they block. `--parts <regex>` runs only the matching parts after setup, to try a change; such a run always fails. `--stall-origins` limits the repeated-stall part to the private HTTPS or the loopback origin, to replay one; the part then fails, as it needs both. `--keep` leaves the containers running for inspection.

The check first ties the run to its inputs: the Kiroshi revision, each build's report, listing and release input, the verified downloads and the image. A build made at another revision counts only when every path a build reads has the same tree at both revisions, and the report says which. Then it starts, on one Docker network named for the run:

- a Desktop container with a fresh profile, a virtual display, the synthetic project, a second unmodified server that Desktop pairs as a remote environment, a page for the browser preview, the stock `Replay (dev)` agent, so turns and approvals need no account, and an unchanged copy of that agent playing a synthetic transcript whose reply has a formula, for read aloud's math speech, registered only after Desktop's first run, which would otherwise count it as a ready agent and start differently;
- a loopback service host that shares Desktop's network namespace, serving `http://127.0.0.1:3780`, with the staging controls the transition check uses;
- a private HTTPS service host reached as `https://kiroshi.lan:8443`, with a certificate from a synthetic authority that only the disposable profile trusts.

The repeated-stall part adds, for its own time, a second Desktop for each origin and the packet filter helper.

Every service process runs from `packages/service` at the checked revision in `node:26-slim`. Desktop is unmodified. Every launch passes Chromium's `--enable-speech-dispatcher` switch, without which Chromium lists no system voices on Linux; setup records the voices without and with it, so results that need voices describe a Desktop started this way, not a default install. Every user action in Desktop's own menus, picker and dialogs goes through the X server. DevTools reads the window, clicks and types inside it, and records its documents, responses and failed requests.

Wherever a part has a loaded window, retention has finished and the window holds the part's own work: a pending approval, a running turn of the Replay agent's long stream, an unsent draft and a command running in the background of a terminal. Each check of that work reads the route and composer from the window, the turn and approval from the backend through the `t3` CLI, and the file the terminal command keeps writing.

## Parts

| Part | What it does |
| --- | --- |
| `bundled-start` | Meets Desktop's welcome with its T3 sign-in, skips it, adds the project, pairs the second server and records the bridge, the backend addresses and the environments. Opens the stock T3 Connect sign-in from **Settings → Sharing & access** and records the step it shows, without entering anything |
| `sign-in` | Opens the same sign-in through Kiroshi and compares its heading, providers, fields and origin with the bundled frontend's. Completing sign-in needs a T3 Connect test account. The operator's decision of 2026-12-17 moved that evidence to final acceptance, so the part reports it as deferred, and with `--final-acceptance` as blocked until a run with an account exercises it |
| `first-selection` | Chooses the loopback service in **Use Custom Frontend…** with work running; no fingerprint prompt on loopback. Checks the saved source, the served `index.html`, the same bridge and addresses, the paired environment, no Kiroshi sign-in, and that the route, draft, turn, approval and terminal command continued |
| `signed-assets` | Reads the signed configuration, imports a signed plugin bundle under Desktop's content security policy, and shows the same bundle refused from the service's origin outside Desktop's proxy |
| `watch-reconnect` | Ends the watch from the service, then stalls it for three missed heartbeats, while assets keep answering. Desktop reloads the window once on the same instance; the work continues |
| `service-outage` | Stops the service process and opens every previously unused settings page, the other top-level pages, a new thread, the terminal opened before the outage and a new one, a file, the diff, the browser preview and a Git action (a new branch). Each view must show its own title and text and a control's result, such as a list of choices opening or a switch changing and changing back; `walk.mjs` names them. Workflows, which are off in a new profile, show only a notice with no control, so that page's check is its title and notice, and says so. The window must stay in the same document without Desktop's unavailable page. Then the service returns |
| `fresh-loads` | With the service stopped: native **Reload**, **Force Reload**, Ctrl+R, the stock reload action and a renderer crash, each on its own. Records the unavailable page and the View menu, then starts the service and waits, without input, for Desktop to return the window to Kiroshi. Records where it landed before anything navigates: a reload must keep the route; the crash's landing goes to `bundled-recovery`. Then the work must be intact, and after the crash the terminal must take input |
| `bundled-recovery` | With the service stopped: **View → Restore Bundled Frontend**, and the unavailable page's **Use bundled frontend**, each with the work checked and the saved source cleared. Crashes the bundled frontend's renderer the same way; Kiroshi's landing must be the bundled frontend's, and the work and terminal must be intact |
| `same-version-restart` | Replaces the service process under the same key, holding the first `signed-handover` interval until the replacement passed its startup checks and the second until its watch is answered. Records the times and one reload |
| `same-version-promotion` | Promotes the candidate four times, running each handover probe (navigation to an unopened view, checked as `service-outage` checks it, and native **Reload**) in each interval, and rolls back after each. Every handover, here and in every other part, must show its sequence in order: the replacement released, then Desktop's watch accepted, then the replacement's document, with only a Reload probe's unavailable page before the release; one new document, or with **Reload** two, and the work intact. The release, watch and document times are recorded with it. **Reload** meets Desktop's unavailable page in either interval. In the first, with no listener, the operator's ruling of 2026-12-15 accepts it; in the second, where the replacement already answers, their decision of 2026-12-17 accepts it. Each acceptance, like that of the handover's single automatic reload, applies only when the sequence above held, the window recovered by itself and the work is intact; otherwise the part fails |
| `rollback` | The same-version rollbacks of `same-version-promotion` |
| `failed-promotion` | Starts another build as an operator would while the service still holds its address. The start must exit 3 and leave the recorded builds, the running service and the window as they were. Then a restart serves the active build, a rollback the known-good build and a second rollback the active one again |
| `desktop-start` | Quits and starts Desktop with the service up, then with it down; records the bundled start, that no switch happens 20 seconds after the service returns, and the manual return |
| `private-https` | Chooses the HTTPS service: Desktop's trust dialog and the fingerprint it saved. Blocks the network path briefly, opening unopened views and retrying a failed first use in the same document, then for 60 seconds, after which Desktop reconnects |
| `identity-change` | Answers at the saved address with another key: Desktop keeps the loaded document, Reload meets the unavailable page, the picker warns that the identity changed, and Desktop starts on its bundled frontend |
| `repeated-stalls` | On the private HTTPS origin, then on loopback: starts Desktop again with Chromium's network log (`--log-net-log`, recorded) against a new process of the same service and key, and makes its work. A second Desktop with its own profile and work follows the same service, on loopback from the same container and source address, under another group, and on HTTPS from a second container with another address; it starts on the saved source as Desktop saved it for the first. After a healthy baseline of signed probes and native **Reload** around an idle minute, twelve stalls of the first session's watch alone, alternately a paused heartbeat through the staging control and a 60-second block of that session's connections in the packet filter. After each: Desktop opened a new watch and its automatic reload reached a usable window, never the unavailable page, within twice the first stall's time from the new watch, judged as [Timing validity](#timing-validity) says, and landed on the route the window showed before, read as soon as the window was usable and before anything navigated; a signed probe (the median of three) and native **Reload** stayed within twice the slowest healthy time, and **Reload** landed on its route too; every new document, both sessions' starts, the selection when made, the healthy **Reload**s and session 1's restart at the end included, has its own row among the document loads with its DOM check and first visible frame times, which the limits leave as they were, on the DOM check; the work is intact in both sessions; the second session kept its document, its watch and its heartbeat, with probes within twice its own healthy time; direct health and signed requests from the service's host answered 200 with the same instance and fingerprint; neither saved source changed and no dialog opened. The service may hold no more of the first session's watches after the last stall than after the first. Three failed stalls in a row stop a run. Each reload awaits the same judgment as `watch-reconnect`. Every timed limit is judged under [Timing validity](#timing-validity), from the host load sampler's rows, which the run keeps as `hostLoad` with its `waits` and each stall's `timing`. For diagnosis only, the second session also runs with Chromium's network log, and CPU samplers in the Desktop and service containers record the CPU used around each signed probe; the run's `probeDiagnostics` place every probe sample among the service's answer, Desktop's network stack and the CPU in those containers and on the host. The raw network logs and samples, which name this workspace's processes, stay in `work/` |
| `tampering-and-origins` | A relay changes a signed plugin bundle and the document after signing; Desktop refuses both. Desktop's picker refuses a public origin and an origin with a path. The service refuses another page origin, another host, a request without Desktop's challenge and a public origin at startup |
| `at-use` | First downloads the stock speech model and turns on System voices and math rendering. Then, in a fresh document with nothing used yet, stops the service and uses, for the first time, each feature group the build report lists as fetching assets at use, and the license list and the stylesheet's fonts for other scripts. The build's `epub-preview.html` is the mobile apps' EPUB page; Desktop shows EPUB with the Office viewer and never loads it. The part runs in a Desktop session started with Chromium's network log (`--log-net-log`, recorded). Desktop fetches every custom-frontend asset from the service itself, so the log shows each fetch it attempted, when and how it ended, also those the window's DevTools never see, such as a worker's script or voice input's audio worklet. Each step names the group's files it should fetch. A group counts only when its own step requested them during the outage, as the window or the network log saw in that step's time, and, separately, the feature then worked and loaded them after the service returned and every step ran again; after the return the service's own log also counts. A request after the return never stands in for the outage's: a group without an outage request is unproven, which blocks. The raw network log stays in `work/` and is not published. A feature that fails during the outage goes to the operator. The capture sounds need Wayland, so that group blocks unless `--wayland-evidence` gives the capture-sounds trial for the same build, whose results then stand for it. The MCP dialog's images need a T3 Connect account and the device frames a supported iOS Simulator: the operator's decision of 2026-12-17 moved both to final acceptance, so they are deferred, and blocked with `--final-acceptance` until a run exercises them |
| `repeated-loads` | Three cycles of restart, promotion and rollback in the same profile with the compiled-code cache kept, recording the time to a usable window, the work and the native recovery menu each time |
| `measurements` | Cold starts of Desktop on its bundled frontend, on the stock reference served by the same signed service, on Kiroshi, and on the same Kiroshi build with an empty retained list, which differs only in `index.html`. Records the time until the usable-window DOM check passed and until the window visibly showed the app, first contentful paint, JavaScript heap in MB, DOM nodes, renderer memory as proportional set size in MiB and the signed requests each start made, from the service's totals read just before the launch and after the window settled. The difference between the two Kiroshi variants is what retention costs |

## Timing validity

Every limit in `repeated-stalls` is twice a time measured on the same host, which other workspaces share. CPU they take can lengthen a healthy baseline, which loosens its limit, or a later measurement, which fails it. [`timing-validity.mjs`](timing-validity.mjs) declares how the part judges each timed measurement, and [`host-load.mjs`](host-load.mjs) samples the host for it. The rule was declared and committed before any run used it, and each run keeps the rule it used as its part's `timingRule`.

- **Load outside the check.** Every 200 ms the sampler records the host's busy time from `/proc/stat`, which this workspace's container reads for the whole host, and the CPU of every process that might be the check's: the run's containers, by the prefix of their names; the harness and everything it started, the sampler included; and Docker's daemon, containerd, its shims and its proxies. The rest of the busy time is load outside the check. A process it cannot attribute counts as the check's, so the check's own CPU, however high, never excuses its own delay. It also records CPU pressure for the host and for this workspace, interrupt time and steal time, for explanation only.
- **Invalid measurements.** A measurement is judged from 500 ms before it started to its end, a signed probe's three requests included. It is invalid when CPU outside the check averaged 45% of the host or more, or reached 70% in any 200 ms. An invalid measurement neither passes nor fails: the report gives its value and what its comparison would have said, and the comparison blocks the run. Rows that do not cover the measurement, or that fail their integrity checks, are missing data and block the same way.
- **Baselines.** A healthy measurement sets a limit only when valid. After the two healthy rounds, the part takes up to two more before the first stall, until each kind (session 1's signed probe and native **Reload**, and session 2's signed probe) has two valid values. Invalid ones stay in the record and the report. A kind still short of two valid values has no limit, and every comparison against it blocks. The automatic reload's reference is the first stall's own reload: when it is invalid, every automatic comparison blocks, with no substitute. The report names the measurement that set each limit and the load during it.
- **Failures.** A valid measurement over its valid limit fails the part, whatever else in the run is invalid. Functional failures, missing evidence and landings elsewhere fail or block as before; load never excuses them.
- **Waits.** Before each action the part starts and times, each healthy round's probes and **Reload** and each stall's probes and native **Reload**, it waits until acting keeps the measurement clear of every five-minute mark of the clock, from 2 s before to 12 s after, and until load outside the check over the last second is under both thresholds. Each stall begins only when Desktop's expected reconnect and automatic reload, 25 to 50 s after a paused heartbeat and 55 to 75 s after a block begins, keep clear of a mark; that places the end of a block without lengthening it. A wait stops after 90 s and the part acts anyway; the measurement is then judged as it was taken. Every wait is recorded with what it waited for. No stall, recovery or measurement is shortened, changed or skipped.
- **Settling again.** The check, and [`reassess.mjs`](reassess.mjs) for a saved run, judge timing from the run's host load rows and each measurement's value, start and end, never from a verdict the run saved. A run saved without host load rows, as every run before this rule was, blocks on timing; its own failures still stand.
- **Calibration.** The thresholds were set on retained data only, the two runs at `27c3428`. Of the 78 reload windows of their repeated-stall parts, they flag exactly the four that ran under load outside the check, with means of 49 to 79% and peaks of 84 to 95%; the other 74 had means of at most 29% and peaks of at most 39%. They are not tuned after any later run.
- **Attempts.** One head gets at most three full runs of the check. Another run follows only one blocked by invalid timing conditions, never one that failed or was blocked for another reason. Every attempt is kept and published.
- **Cold starts.** For diagnosis only, `measurements` records the host's load around each cold start and gives startup medians over the cold starts without load outside the check beside the usual medians. No limit applies there.

## Read the results

`<evidence>/report.md` is the summary: the inputs, each part's result and failures, the missing evidence and the decisions pending apart from failures, every document load with the time to the DOM check and to the first frame that shows the sidebar's text, each signed handover's intervals and probe, each repeated stall with its timings and the first session's watches on the service, where each fresh document landed, each at-use group with its step, files and outcome, the feature exceptions for the operator and the startup, memory and request medians. `<evidence>/results.json` holds every observation, `actions.jsonl` every action with its time, `shots/` the screenshots named there, and `work/logs-*` each service process's own log.

A DOM check passing is not the same as a usable window on screen: the report gives both times for every load. A screenshot is evidence of what was shown, never by itself of a view working.

## Settle a saved run again

[`reassess.mjs`](reassess.mjs) settles a saved run's `results.json` against the decisions recorded now, without running anything or changing the run's files, and writes the settled results and a report to a new folder. It takes the same `--wayland-evidence` and `--final-acceptance` options:

```sh
node scripts/signed-check/reassess.mjs --results <evidence>/results.json --out <new dir> \
  [--wayland-evidence <capture-sounds trial>/results.json] [--final-acceptance]
```

Settling again judges every timing of `repeated-stalls` under [Timing validity](#timing-validity) from the saved host load rows; a run saved without them blocks on timing.

The regression tests run the decisions on [saved results](test-data/) of run 7 and its capture-sounds trial, trimmed by `test-data/trim.mjs` to the fields the decisions read, with negative controls.

## Clean up

Without `--keep`, the check removes its containers and network when it ends. Remove the evidence directory and the images when no longer needed.

## Capture sounds under Wayland

SnapShots, whose two capture sounds are among the files fetched at use, need a Wayland session; under X11 the stock settings page says so and disables them, so the `at-use` part reports that group as blocked. [`wayland-capture.mjs`](wayland-capture.mjs) is a separate trial for it. Build its image on top of this folder's image:

```sh
docker build -f scripts/signed-check/wayland/Dockerfile --build-arg SIGNED_IMAGE=<signed-check image> \
  -t <wayland image> scripts/signed-check/wayland
node scripts/signed-check/wayland-capture.mjs --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi> --image <wayland image> --out <evidence> [--prefix <name>] [--cdp-port <port>]
```

The image adds the sway compositor, the wlroots and GTK desktop portals, PipeWire and grim. [`wayland/start.sh`](wayland/start.sh) starts a disposable desktop: sway on its headless backend with one output and no input devices, and the portals, PipeWire and PulseAudio on the container's own session bus. The screen-capture portal shares that output without asking, because no one is at the display. Nothing reaches the host's display, capture or permissions. Desktop runs unmodified with `--ozone-platform=wayland` and a loopback service shares its network.

| Part | What it does |
| --- | --- |
| `setup` | Records the session, the portal versions and the packages |
| `bundled-reachability` | Completes the welcome, checks that Desktop offers portal capture, turns SnapShots on, records the stock setup, whose shortcut step needs a GlobalShortcuts portal this session lacks, restarts Desktop with SnapShots on, and plays both sounds from the **Snapshot sound** menu. Each must load its file, start its media player and show a PulseAudio stream |
| `signed-first-use` | Writes the saved source Desktop writes when a user chooses the service, since this session has no native menu input, and starts Desktop on Kiroshi. With retention finished, stops the service and plays each sound for the first time in that document. Each must request its file and the window must keep its document; a sound that fails then goes to the operator |
| `signed-recovery` | Starts the service, waits for Desktop to reload the window and for it to settle, and plays both sounds again, with the same checks as the bundled frontend |

It takes about three minutes and writes `report.md` and `results.json` like the signed check. An actual capture is not part of it: in this session the stock command palette offered no capture command (searched for snapshot, Take, capture and window), and the capture shortcut needs the missing GlobalShortcuts portal. The settings menu's **Play** items call the same function a capture calls to play its sound.

## Cross-release parts

[`cross-release.mjs`](cross-release.mjs) runs the parts of `transition-check` whose Desktop and build belong to different releases: `version-mismatch`, `cross-version-promotion` and the cross-version `rollback`, between the known-good build's release and a newer candidate's, such as the [upgrade rehearsal](../upgrade-rehearsal/README.md)'s two releases. It uses an unmodified Desktop of each release, verified as the rehearsal verifies its installers. The older Desktop is the known-good build's release and the newer Desktop the candidate's.

### Prepare the newer release

Use the known-good build, its verified downloads and its image from [Prepare](#prepare). For the newer release, verify its downloads, build its stock reference and its Kiroshi build, and build its two images, each into its own new directory:

```sh
node scripts/stock-reference.mjs desktop --input release-inputs/v0.1.17-nightly.20261215.6275.json --out <newer downloads>
node scripts/stock-reference.mjs build --input release-inputs/v0.1.17-nightly.20261215.6275.json --out <newer stock>
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.17-nightly.20261215.6275.json \
  --out <newer kiroshi> --stock <newer stock>
docker build -f scripts/desktop-check/Dockerfile --build-arg RELEASE_VERSION=0.1.17-nightly.20261215.6275 \
  --build-arg DESKTOP_ASSET=T3-Code-Nightly-x86_64.AppImage --build-arg DESKTOP_SHA256=<sha256> \
  --build-arg SERVER_ASSET=t3-0.1.17-nightly.20261215.6275-linux-x64.tar.gz --build-arg SERVER_SHA256=<sha256> \
  -t <newer desktop-check image> <newer downloads>
docker build --build-arg DESKTOP_IMAGE=<newer desktop-check image> -t <newer signed-check image> scripts/signed-check
```

The digests are the ones `<newer downloads>/desktop.json` records as verified.

### Run them

```sh
node scripts/signed-check/cross-release.mjs \
  --known-good-input release-inputs/v0.1.16.json --known-good <kiroshi> \
  --known-good-downloads <downloads> --known-good-image <signed-check image> \
  --candidate-input release-inputs/v0.1.17-nightly.20261215.6275.json --candidate <newer kiroshi> \
  --candidate-downloads <newer downloads> --candidate-image <newer signed-check image> \
  --out <evidence> [--prefix <name>] [--cdp-ports 19640,19641] [--parts <regex>] [--keep]
```

It takes about 15 minutes. Each part ends and is settled against [`decisions.mjs`](decisions.mjs) as in the signed check, with the same exit codes, `--parts` and `--keep`. The run first ties each build to the checked revision, its release input, its verified downloads and its image as the signed check does, requires the candidate's release to be newer, and reports the upstream CI each build read for its release commit, with each failure a release input accepts and the reason it records. No other upstream CI failure passes. Then it starts, on one Docker network named for the run:

- a Desktop container for each release, as in the signed check, with its own fresh profile, the synthetic project and the stock `Replay (dev)` agent of its own release, and the synthetic certificate authority trusted in that profile only;
- one staging service host reached as `https://kiroshi.lan:8443` from both Desktops, with the staging controls. Its signing key and builds live in a state folder new to the run, it publishes no port and joins no other network, which setup reads back from Docker before anything else. It serves only the two builds given, and nothing is published from it.

Desktop starts with its DevTools port and Chromium's network log (`--log-net-log=/tmp/netlog-<older|newer>.json`), and no other switch; the report records each command line. Setup records from each Desktop's own update state that `T3CODE_DISABLE_AUTO_UPDATE=1` turned automatic updates off. Each user's choice of the service compares the fingerprint Desktop shows with the service's and trusts it. Every handover holds both `signed-handover` intervals as the signed check does, and is gated for each Desktop that follows the service: release, watch acceptance, then that Desktop's document; one new document, or two with a **Reload** probe; and the work intact. A Desktop without a watcher must keep its document through the handover with its work intact. Each Desktop holds its own pending approval, running turn, unsent draft and terminal command. Each trial builds new work on both Desktops. The final restart builds new work only on the older Desktop: the newer Desktop's is the variant trial's, carried through its rollback and **Restore Bundled Frontend** and checked again as it stands. Before a handover nothing navigates a Desktop to its work: the route it shows is recorded, and a lost route fails. On Kiroshi's mismatch page the stock app does not run. There the route, turn, approval and terminal command are checked, and the draft is checked again once the bundled frontend or a matching build shows it.

The service logs how many watches it answered, not whose. Desktop opens its watch with Electron's `net.fetch`, so each Desktop's own network log names its own watch requests: when each started, when its response arrived and when it ended. When the run ends, both Desktops quit, which completes their logs, and every choice of the service, handover and restore is checked against them:

- A Desktop that follows the service must accept exactly one watch of its own in that window, and its own new document must begin after that watch was accepted. A Desktop that does not follow must neither ask for a watch nor accept one.
- Afterwards each Desktop must follow with the watches the case expects. After a handover, that is one for each Desktop that follows. After **Restore Bundled Frontend**, it is none on that Desktop, and no Desktop may ask for a watch. After a choice of the service, it is one on the Desktop that chose.
- The service's count of accepted and open watches must equal the two Desktops' sums.

**Restore Bundled Frontend** stops Desktop's watcher, but stock Desktop leaves that watcher's stream open until the serving process ends it. In the first runs that stream stayed open for several seconds, until the next handover stopped the process. Desktop asked for no further watch and loaded no document when it ended. The check counts such a stream as held and left open at that Desktop's restore, not as following, and the report lists it.

A missing, misattributed or late watch fails the part, and no decision applies to that handover. Every new document needs its DOM check time and visible frame time, including each Desktop's first start on its bundled frontend and the unavailable page each native **Reload** probe meets. A document no frame showed fails its part.

[`cross-release-rules.mjs`](cross-release-rules.mjs) settles the run, live and on reassessment, against the matrix the case prescribes, whatever arrays the run saved. It derives each transition's case again from what the run observed, never from the checks or summaries it saved:

- The run must hold every part, and the promotion and rollback parts every trial: navigation and native **Reload**, each in the first and in the second interval, then the rollback's variant start, each once.
- The releases must map to their Desktops, the candidate's being newer, and each Desktop image must be labelled for its release and carry that release's verified downloads. Each Desktop must report its own release with automatic updates off. The staging service must start with the known-good build, publish no port and join only the run's network.
- Every prescribed document must have exactly one timed row of its kind, named by its step, in order, with the window's address. Each Desktop's own record of the documents its window loaded, which the run saves as `documentEvents`, must hold exactly one document for each of that Desktop's rows, at the same address, and none that no row records. Two Desktops' documents at the same moment stay apart, since each Desktop keeps its own record.
- Every prescribed choice, handover, restore and the final restart is recounted from each Desktop's own watch requests, as `watchRequests` saves them, with the roles, documents and expected watches the matrix gives. Each happens inside the part that recorded it, after the one before it.
- Each choice of the service needs Desktop's trust dialog, trusted. Desktop must save the staging service's origin and fingerprint. The window must show the build the matrix says is served, either with retention complete or on the mismatch page naming both releases, with neither the stock app nor the extension runtime started. The work must be intact where the case checks it.
- Each **Restore Bundled Frontend** needs the mismatch page it started from, the bundled frontend, the cleared source and the work intact.
- Every work check names the work it checked by its route (`workRoute`). That must be the work its trial or part built, as the run records it (`work`). At the final restart, the newer Desktop's must be the variant trial's.
- Each handover needs:
  - the replacement's build listing and signing key;
  - the moments of both intervals, as `timelineMs` records them (the old process told to stop and gone, the replacement told to listen and answering, the watches released), in order, with the watch window starting at the release;
  - the service's own status afterwards, its open watches those of the watch record, none held, holding or stalled.
- In each handover, each Desktop that follows must:
  - show the served build, with the mismatch page checked again where it lands there;
  - load from the old process's stop exactly one document after the release, plus the unavailable page before it when it ran the **Reload** probe;
  - keep its work, at the route it showed as the handover began (`routeBefore`).
- In each handover, each Desktop without a watcher must keep the document it had, marked at the start, load none, show no custom frontend, save no source and keep its work. Its route at the start is its work's, as for a Desktop that follows. This includes the newer Desktop at the final restart.
- The trial's probe must be the one the matrix prescribes, in its interval, on the older Desktop. It is recorded with its action, its start and end inside that interval and its outcome. Navigation needs the view it opened in the same document, with no document loaded meanwhile. **Reload** needs Desktop's unavailable page as the document its row shows, begun and loaded during the probe.
- The start and end states each sequence prescribes.
- What the run saved about any of these, its checks, summaries and counts included, must equal what its observations give, and each record must refer to its own row.

A missing part, trial, row, record, observation or source is missing proof and blocks; a missing part is settled as blocked. A duplicate, a substitution, any contradiction or any observed failure fails. A decision applies only to a handover the rules settled, for the probe its trial prescribes, in a part with neither. A saved run from before these observations were recorded blocks.

| Part | What it does |
| --- | --- |
| `setup` | Starts both Desktops, times each first start on the bundled frontend to its welcome and takes a screenshot of the welcome, completes each welcome without sign-in, and records each Desktop's version and update state from its bridge and its launch command. Starts the staging service with the known-good build and records its isolation. These two first starts are timed rows but have no load event: they load before the check attaches to the window |
| `version-mismatch` | The newer Desktop, on its bundled frontend with work running, chooses the service while it serves the known-good build. Desktop asks to compare the fingerprint, and the window shows Kiroshi's mismatch page naming both versions, with neither the stock app nor the extension runtime started. The page's **Restore Bundled Frontend** returns the window to the bundled frontend with the saved source cleared and the work intact. A restart of the service then reaches no Desktop, which shows that neither has a watcher. The manual return to Kiroshi is recorded in `cross-version-promotion` |
| `cross-version-promotion` | The older Desktop chooses the service and runs the known-good build. Then five trials, each from the case's start. In each of the first four the candidate is promoted with one handover probe in one interval on the older Desktop: navigation to an unopened settings view and native **Reload**, each in the first and in the second interval. The older Desktop lands on the candidate's mismatch page and its user restores the bundled frontend. The newer Desktop's document stays the same, and its user chooses the service again and starts the candidate. The fifth trial is the rollback's variant start: the older Desktop's user stays on the mismatch page |
| `cross-version-rollback` | Each trial's rollback, run right after its promotion. The newer Desktop lands on the known-good build's mismatch page and its user restores the bundled frontend. The older Desktop's document stays the same until its user chooses the service again, or in the variant it still watches and starts the known-good build by itself. Then a restart shows the end state: the older Desktop follows the service, and the newer Desktop does not, keeping its bundled document and the variant trial's work |

`report.md` lists both releases' inputs, builds, verified downloads, images and upstream CI, the staging service and each Desktop's version and update state. It also lists each part, every document load of each Desktop with the time to its DOM check and to its first visible frame, each handover's intervals, probe and order, each Desktop's own watches for every choice, handover and restore, and each trial's observed sequence step by step. For the mismatch page, the visible frame is the first one that shows the page's versions; for the unavailable page and the welcome, the first that shows their text. A load after a choice in the picker is timed from opening **View → Use Custom Frontend…**, so it includes typing the origin and the trust dialog; a load after a handover is timed from the release. `results.json` holds every observation, `actions.jsonl` every action with the Desktop that made it, `shots/` the screenshots named there and `work/logs` each service process's own log. `work/state` holds the run's synthetic signing key and build copies, and `work/netlog-*.json` each Desktop's raw network log; neither is published. `results.json` keeps each Desktop's watch requests read from its log.
