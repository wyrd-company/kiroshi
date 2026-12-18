# Stock comparison

This folder compares a Kiroshi build with the bundled frontend of the same T3 Code Desktop release, the way a user meets both, with plugins off. It runs the first part of the [acceptance scenario](https://github.com/wyrd-company/kiroshi/issues/3#acceptance-scenario) in two fresh Desktop containers that start alike: one stays on the bundled frontend, the other switches to Kiroshi served by the [Kiroshi service](../../packages/service/README.md). Every step asserts what its surface did, and the two arms' observations are compared. It is the release routine's comparison of changed surfaces in matching Desktop against the bundled frontend of the same release, one of the [release gates](../../docs/technical-designs/release-routine.yml).

The comparison does not prove the outage, first use, handover, private HTTPS, tampering or startup and memory behavior; the [signed Desktop check](../signed-check/README.md) does. [`changed-surfaces.mjs`](changed-surfaces.mjs) names, for every change in the [change set](../../derivation/change-set.mjs), the surface it reaches and the steps or other checks that compare it.

## Prepare

You need Docker, Node.js 26.14.0 first on `PATH` and a checkout with no uncommitted changes. Use a passing Kiroshi build with the same build inputs as the checkout, the verified downloads of its release and the signed check image, prepared as the [signed Desktop check](../signed-check/README.md#prepare) describes.

## Run

```sh
node scripts/stock-comparison/compare.mjs --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi> --downloads <downloads> --image <signed-check image> --out <evidence> \
  [--prefix <name>] [--cdp-port <port>] [--steps <regex>] [--keep]
```

It takes about ten minutes. It first ties the run to its inputs: the Kiroshi revision, the build's report, listing and build inputs, the verified downloads and the image. Then it runs the two arms one after the other, each in its own container with a fresh profile, the synthetic project, an unmodified second server, the page for the browser preview and the stock `Replay (dev)` agent, as the signed check's containers have them, and a small test in the project for the terminal to run. Desktop starts without extra Chromium switches. The Kiroshi arm adds a loopback service process that shares the Desktop container's network and serves the build from `packages/service` at the checked revision. Run it only while no other timed Desktop check uses the same host.

`--steps` runs only the matching steps after the two setup steps, to try a change; such a run always fails. `--keep` leaves the containers running.

## Steps

Both arms run every step through the window's own controls and Desktop's menus.

| Step | What it does |
| --- | --- |
| `bundled-setup` | In the bundled frontend: skips the welcome's sign-in, adds the project, pairs the second server, adds a keybinding in **Settings → Keybindings** (Ctrl+G for the terminal), selects the stock `T3 Chat` theme (`t3-chat`), finishes a thread and leaves two approvals waiting |
| `switch-frontend` | Kiroshi: **View → Use Custom Frontend…** with the loopback service. Bundled: **View → Reload**. Checks the route, the desktop bridge and backend address, the paired server without a second pairing, that nothing asks for a Kiroshi sign-in, and that the saved `t3-chat` selection survives as active `Rose` in all five Appearance contexts with matching light and dark colors before returning to the default theme |
| `resume-thread` | Opens the finished thread from the sidebar and reads its history, controls and the thread details panel |
| `worktree-launch` | Starts a long streaming turn in a new worktree, with the workspace picker's choices |
| `switch-while-streaming` | Opens the other thread while the reply streams and comes back; the turn keeps streaming |
| `answer-question` | Answers the agent's question with one of its choices |
| `answer-approval` | Approves one waiting command and leaves the other waiting |
| `sidebar-search` | Searches the sidebar's threads |
| `review-file` | Opens a source file with Ctrl+P and reads the right panel's launcher |
| `diff-feedback` | Opens the diff, comments on a changed line and sends the comment to the agent |
| `terminal-test` | Opens the terminal with the configured Ctrl+G and runs the project's test with TAP output, asserting exit 0 and the `# tests` / `# pass` / `# fail` summary |
| `browser-preview` | Loads two distinct synthetic fixture frames in the browser preview and asserts the active preview surface (native Desktop webview slot or server canvas) paints each fixture marker, rejecting blank and stale frames |
| `git-and-remote` | In the paired server's project: creates and switches to a branch, and runs a command in its terminal |
| `reload-and-return` | Leaves a draft, reloads with **View → Reload** on the streaming thread and returns; the route, draft, turn and waiting approval survive |
| `shortcuts` | Presses default shortcuts and records what opened and where focus went |
| `settings-and-pages` | Reads every settings page, every top-level page and the command palette: content, controls and their state, which shows the conditional features each frontend offers |
| `identity-surfaces` | Reads About, Appearance (asserting all five Rose preset contexts in Kiroshi with no `T3 Chat` preset text), the welcome route and an unknown route, and fetches `NOTICE.txt` |
| `native-restore` | Kiroshi: **View → Restore Bundled Frontend**. Bundled: **View → Reload**. Then the resulting state: route, draft, threads, turn, approval, paired server, branch and the configured shortcut |

Each step records its own checks, which must pass in each arm, and its facts: the route and title, each region's text by line, its controls with their state, what has focus and where the main regions sit, and step-specific results such as the backend's view of each thread. [`verdict.mjs`](verdict.mjs) compares the facts after removing what differs between any two runs: generated ids, clock and elapsed times, each container's host name and the random part of a worktree's name. It also sets aside the app's name, the five intentional Rose preset contexts in Appearance (without masking factual account or service references to T3 Chat), and Kiroshi's notice row in Settings → About, which the identity audit records instead. Any other difference fails the step. A fact whose key starts with `_` is recorded but not compared, for views that show the machine rather than the frontend: Settings → Diagnostics, a live view of processes, the server's samples and its trace failures, is compared by its text before the first section, the sections it shows, and its stable controls and their states (excluding only per-process and per-failure-row controls); Maintenance and the usage page by their lines without numbers and their controls.

## The identity audit

Every surface Kiroshi showed is searched for the app's name, in its text, labels and title. Each mention of T3 Code, or of T3 alone, must be listed in [`identity-review.json`](identity-review.json) with the reason from the [branding review](../../derivation/branding-review.json) that allows it and where it comes from, or with a question for the operator. A mention nobody reviewed, or one awaiting the operator, leaves the comparison `pending-decision`. The audit requires actual visible unofficial-build notice evidence in the viewport—both the rendered sidebar `unofficial` label and the full home-link `title`, or visible full notice text on screen—distinguishes a collapsed offscreen sidebar (still requiring both its offscreen label and full title to remain intact) from a missing notice, and checks that any surface without a notice is in `noticeExceptions` (only `#/welcome` under the 2026-12-17 operator decision).

## Read the results

`<evidence>/report.md` lists the inputs, each step with its result, failures and mismatches, the identity audit, where the notice appears and what the comparison does not cover. `<evidence>/results.json` holds every observation of both arms, `<evidence>/<arm>/shots/` a screenshot of each arm after each step, named `<arm>-<step>.png` for side-by-side reading, and `<evidence>/<arm>/actions.jsonl` each native action with its time. A screenshot shows what was on screen; it never proves on its own that a surface worked.

The run exits 0 only when every step passed in both arms with the same facts and the identity audit has nothing open. The regression tests, `node --test scripts/stock-comparison/`, run the decisions on synthetic observations with negative controls, and check that every change in the change set names its surface.

## Clean up

Without `--keep`, each arm removes its containers and network when it ends. Remove the evidence directory when no longer needed.
