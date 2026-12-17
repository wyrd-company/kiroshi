# Signed Desktop check

This folder runs a Kiroshi build from the [Kiroshi service](../../packages/service/README.md) in unmodified T3 Code Desktop of the same release, the way a user meets it. It proves the same-release parts of the [release routine](../../docs/technical-designs/release-routine.yml)'s `transition-check`, the service's trust rules and what a loaded window does while the service is unreachable, as the [frontend transitions](../../docs/technical-designs/frontend-transitions.yml) design and the [retained asset assumption](../../docs/assumptions/retained-assets-survive-service-loss.yml) describe them. The cross-release parts (`version-mismatch`, `cross-version-promotion` and the cross-version `rollback`) are not here.

## Prepare

You need Docker, Node.js 26.14.0 first on `PATH`, `openssl`, a checkout with no uncommitted changes and about 40 GB of disk. From one release input, build three outputs and verify the matching downloads, each into its own new directory:

```sh
node scripts/stock-reference.mjs desktop --input release-inputs/v0.1.16.json --out <downloads>
node scripts/stock-reference.mjs build --input release-inputs/v0.1.16.json --out <stock>
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json --out <kiroshi> --stock <stock>
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json \
  --change-set derivation/fixtures/combined-change-set.mjs --out <candidate>
```

The candidate is a second Kiroshi build of the same release input, a Kiroshi-only change, which the promotion parts promote over the known-good build and roll back. Build the [Desktop check image](../desktop-check/Dockerfile) from the verified downloads, as [Release inputs](../../release-inputs/README.md#check-the-reference-live-in-an-isolated-desktop) describes, then this folder's image on top of it. It adds only the NSS tools a disposable profile uses to trust a synthetic certificate authority and the library the Node.js runtime of the stock Replay agent needs:

```sh
docker build --build-arg DESKTOP_IMAGE=<desktop-check image> -t <signed-check image> scripts/signed-check
```

## Run

```sh
node scripts/signed-check/signed-check.mjs --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi> --stock <stock> --candidate <candidate> --downloads <downloads> \
  --image <signed-check image> --out <evidence> [--prefix <name>] [--cdp-port <port>] [--cold-starts 5]
```

It takes about an hour. It starts failed and exits 0 only when every part passed. `--parts <regex>` runs only the matching parts after setup, to try a change; such a run always fails. `--keep` leaves the containers running for inspection.

The check first ties the run to its inputs: the Kiroshi revision, each build's report, listing and release input, the verified downloads and the image. A build made at another revision counts only when every path a build reads has the same tree at both revisions, and the report says which. Then it starts, on one Docker network named for the run:

- a Desktop container with a fresh profile, a virtual display, the synthetic project, a second unmodified server that Desktop pairs as a remote environment, a page for the browser preview, and the stock `Replay (dev)` agent, so turns and approvals need no account;
- a loopback service host that shares Desktop's network namespace, serving `http://127.0.0.1:3780`, with the staging controls the transition check uses;
- a private HTTPS service host reached as `https://kiroshi.lan:8443`, with a certificate from a synthetic authority that only the disposable profile trusts.

Every service process runs from `packages/service` at the checked revision in `node:26-slim`. Every user action in Desktop's own menus, picker and dialogs goes through the X server. DevTools reads the window, clicks and types inside it, and records its documents, responses and failed requests.

Wherever a part has a loaded window, retention has finished and the window holds the part's own work: a pending approval, a running turn of the Replay agent's long stream, an unsent draft and a command running in the background of a terminal. Each check of that work reads the route and composer from the window, the turn and approval from the backend through the `t3` CLI, and the file the terminal command keeps writing.

## Parts

| Part | What it does |
| --- | --- |
| `bundled-start` | Meets Desktop's welcome with its T3 sign-in, skips it, adds the project, pairs the second server and records the bridge, the backend addresses and the environments |
| `first-selection` | Chooses the loopback service in **Use Custom Frontend…** with work running; no fingerprint prompt on loopback. Checks the saved source, the served `index.html`, the same bridge and addresses, the paired environment, no Kiroshi sign-in, and that the route, draft, turn, approval and terminal command continued |
| `signed-assets` | Reads the signed configuration, imports a signed plugin bundle under Desktop's content security policy, and shows the same bundle refused from the service's origin outside Desktop's proxy |
| `watch-reconnect` | Ends the watch from the service, then stalls it for three missed heartbeats, while assets keep answering. Desktop reloads the window once on the same instance; the work continues |
| `service-outage` | Stops the service process and opens every previously unused settings page, the other top-level pages, a new thread, the terminal opened before the outage and a new one, a file, the diff, the browser preview and a Git action (a new branch), each asserting its own content and a working control. The window must stay in the same document without Desktop's unavailable page. Then the service returns |
| `fresh-loads` | With the service stopped: native **Reload**, **Force Reload**, Ctrl+R, the stock reload action and a renderer crash, each on its own. Records the unavailable page and the View menu, then starts the service and waits, without input, for Desktop to return the window to Kiroshi with the work intact |
| `bundled-recovery` | With the service stopped: **View → Restore Bundled Frontend**, and the unavailable page's **Use bundled frontend**, each with the work checked and the saved source cleared. Repeats the renderer crash in the bundled frontend for comparison |
| `same-version-restart` | Replaces the service process under the same key, holding the first `signed-handover` interval until the replacement passed its startup checks and the second until its watch is answered. Records the times and one reload |
| `same-version-promotion` | Promotes the candidate four times, running each handover probe (navigation to an unopened view, native **Reload**) in each interval, and rolls back after each |
| `rollback` | The same-version rollbacks of `same-version-promotion` |
| `desktop-start` | Quits and starts Desktop with the service up, then with it down; records the bundled start, that no switch happens 20 seconds after the service returns, and the manual return |
| `private-https` | Chooses the HTTPS service: Desktop's trust dialog and the fingerprint it saved. Blocks the network path briefly, opening unopened views and retrying a failed first use in the same document, then for 60 seconds, after which Desktop reconnects |
| `identity-change` | Answers at the saved address with another key: Desktop keeps the loaded document, Reload meets the unavailable page, the picker warns that the identity changed, and Desktop starts on its bundled frontend |
| `tampering-and-origins` | A relay changes a signed plugin bundle and the document after signing; Desktop refuses both. Desktop's picker refuses a public origin and an origin with a path. The service refuses another page origin, another host, a request without Desktop's challenge and a public origin at startup |
| `at-use` | In a fresh document with nothing used yet, stops the service and uses, for the first time, each feature the build report lists as fetching assets at use. Records what the user sees, that the window stays loaded, and what it takes for each failed feature to work after the service returns |
| `repeated-loads` | Three cycles of restart, promotion and rollback in the same profile with the compiled-code cache kept, recording the time to a usable window, the work and the native recovery menu each time |
| `measurements` | Cold starts of Desktop on its bundled frontend, on the stock reference served by the same signed service (no retention) and on Kiroshi (retention), with the time to a usable and a visible window, first contentful paint, JavaScript heap, DOM nodes, requests and renderer memory |

## Read the results

`<evidence>/report.md` is the summary: the inputs, each part's result and failures, every document load with the time to the DOM check and to the first frame that shows the sidebar's text, each signed handover's intervals, the feature exceptions for the operator and the startup and memory medians. `<evidence>/results.json` holds every observation, `actions.jsonl` every action with its time, `shots/` the screenshots named there, and `work/logs-*` each service process's own log.

A DOM check passing is not the same as a usable window on screen: the report gives both times for every load. A screenshot is evidence of what was shown, never by itself of a view working.

## Clean up

Without `--keep`, the check removes its containers and network when it ends. Remove the evidence directory and the images when no longer needed.
