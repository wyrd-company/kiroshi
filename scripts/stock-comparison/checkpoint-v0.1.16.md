# Signed Desktop checkpoint: v0.1.16 with plugins off

This is the evidence index for the signed Desktop checkpoint of the [stock UI and plugin MVP](https://github.com/wyrd-company/kiroshi/issues/3): base Kiroshi of T3 Code v0.1.16, served signed by the [Kiroshi service](../../packages/service/README.md) to unmodified Desktop v0.1.16, with no plugins, compared with that Desktop's bundled frontend. It gathers what establishes stock behavior, what is still open, and what this checkpoint does not establish, for final acceptance.

**Status: not accepted.** With plugins off, Kiroshi matched the bundled frontend on every step of the [stock comparison](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/report.md): 18 of 18 steps with the same facts, and all 90 checks across both arms passed. Acceptance waits for the repeated-stall regression to be fixed and proven, and for the operator's judgments below. Three checks are deferred to final acceptance.

## Inputs and platform

| Input | Value |
| --- | --- |
| Release input | [`release-inputs/v0.1.16.json`](../../release-inputs/v0.1.16.json): tag `v0.1.16` at `64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`, Desktop and server `0.1.16` |
| Kiroshi build | Built at `83f188b11614c4228fa64bcc67ca0dbfd6700c99`, whose 13 build input trees are the same at the comparison's revision. 2036 files, listing `e47830201571ef8a0c8da0b05b8f65e1df4274b133b3486926ee73e678317105`. Source difference tree `73aabbbd5c12685629854467a31587938f04bd99`, patch sha256 `f1885958eae97fc356442be4699e5b38ec98fd57519eebaa939bf0531dd2414c` |
| Desktop | `T3-Code-x86_64.AppImage`, 268346291 bytes, sha256 `a2ac3008b3335247ec097d3e09d08caf43ce7187fd40f46f930f0d4e4313c8de`, matching GitHub's asset digest and the size and SHA-512 in [`latest-linux.yml`](https://github.com/pingdotgg/t3code/releases/download/v0.1.16/latest-linux.yml) version 0.1.16, verified 2026-12-17 06:03 UTC |
| Server | `t3-0.1.16-linux-x64.tar.gz`, 199321355 bytes, sha256 `f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca`, matching the release's `SHA256SUMS` |
| Desktop image | `ksc9-signed2:0.1.16` (`sha256:b6f3d94228b3126d592936b70c5bacf9ce5b6f354b6cbcaa3ad769ba88e19ef3`), the [signed check image](../signed-check/Dockerfile) on the [Desktop check image](../desktop-check/Dockerfile), labelled with both digests above |
| Service | `packages/service` at the checked revision in `node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5`, loopback origin `http://127.0.0.1:3780` |
| Platform | Linux x64 in Docker 29.10.1: Xvfb at 1440×900, openbox, X11, a fresh profile per run, automatic updates off. Node.js 26.14.0 runs the checks |

## Results

| Evidence | What it establishes | Result |
| --- | --- | --- |
| Upstream checks on the changed source | A fresh build at `9b79fc8c69e2e2eb9cc12b8f9ecdef45d0e2174a` with the same source difference passed the release's type check, boot, 3943 unit tests in 369 files and 946 browser tests in 226 files, and the built document's Desktop release gate | Passed |
| Upstream CI for the release commit | GitHub Actions at `64fe9a6`: 69 succeeded, 28 skipped, none failed of 97 | Passed |
| [Review of the source difference](#the-source-difference) | Every change and where it reaches a user, below | Reviewed; no stock path changes with no plugins |
| [Stock comparison](#the-stock-comparison) | The acceptance scenario in matched bundled and Kiroshi Desktop | 18 of 18 steps the same, 90 of 90 checks passed. The identity audit awaits one operator question |
| [Extension points with no plugins](#extension-points-with-no-plugins) | Sidebar, page, details widget, field and right panel tab against the stock reference | Passed at their revisions |
| [Signed Desktop check, run 10](https://assets.wyrd.foo/kiroshi/pr-19/signed-check/0c50455/report.md) | The same-release transition check, outage and first use, trust, handovers, startup and memory | Pending decision: 15 passed, 5 pending decision, 1 deferred, none failed |
| [Capture sounds under Wayland](https://assets.wyrd.foo/kiroshi/pr-19/wayland-capture/c093e22/report.md) | SnapShots' two sounds at first use and after recovery | Pending decision: 4 of 5 |
| [Repeated watch stalls](https://github.com/wyrd-company/kiroshi/issues/20) | Recovery after repeated watch stalls on a stable identity | **Open regression, blocks acceptance** |

### The source difference

The build applies 102 changes to 57 files: 24 files Kiroshi adds (the extension contract, the host, the sidebar views and `NOTICE.txt`), six replaced icons and the web app manifest, and edits to 26 stock files. [`changed-surfaces.mjs`](changed-surfaces.mjs) names, for every change, the surface it reaches and what compares that surface with stock; its test fails when a change has no entry.

With an empty registry, every edit to a stock file keeps the stock path, as read from the patch:

- **Sidebar and router.** `Sidebar.tsx` projects the thread list through the field controls only when a field groups or filters; with none, `fieldProjection` is false and the stock order, search results and folder rows are used. The widget region renders no widget. The router adds `/kiroshi/$` under the chat layout, a path stock does not use.
- **Right panel and details.** The launcher adds plugin tabs only when the registry has them, so `canAddSurface` is the stock value. `stockPanelTabsFirst` returns the state unchanged without plugin tabs, and `withKiroshiPanelStorage` returns the stock stored value when nothing was saved under the Kiroshi key. The details panel renders no widget.
- **Startup.** `index.html` adds the stylesheet fallback listener, the build data and the Desktop release check before the stock bootstrap. `main.tsx` starts the runtime with the stock startup promise.
- **Identity and notices.** The window title, the display name, the splash, the sidebar's name and mark, standalone pages, the welcome, the read aloud preview, the star prompt, the linked prompt notice, the startup error page, the theme's name and the web client's label name Kiroshi; the notice appears on the splash, the sidebar, Settings → About → Legal and the startup error page. `APP_DISPLAY_NAME` no longer takes Desktop's injected display name; it forms `Kiroshi` with the stage label, which the comparison shows as `Kiroshi (Beta)` where the bundled frontend shows `T3 Code (Beta)`.

These changes reach no surface this comparison can show, and are covered elsewhere: the icons and web app manifest (the build's identity checks), the startup error page (the outage check's failed start and the version check), the star prompt, the hidden-character notice of linked prompts and the label a browser session reports to its server (the branding review). `bundledDev.test.ts` is an upstream test.

### The stock comparison

[`compare.mjs`](compare.mjs) ran at `367bb270a522d8262bb6e4dc50eb9634285a4bba` from 21:39 to 21:50 UTC on 2026-12-17, under the host's Desktop lock: [report](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/report.md), [observations](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/results.json), [log](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/run.log), and each arm's screenshots and native actions under [`bundled/`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/bundled/actions.jsonl) and [`kiroshi/`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/kiroshi/actions.jsonl). Both arms started from fresh profiles in the bundled frontend, with the same project, a paired second server, Ctrl+G added for the terminal in Settings → Keybindings, a finished thread and two waiting approvals. Then the Kiroshi arm chose the loopback service and the bundled arm reloaded.

| Area | Steps | What both arms showed and kept |
| --- | --- | --- |
| Connection | `switch-frontend` | The same route, desktop bridge and backend address; the paired server still listed with no second pairing; no Kiroshi sign-in or pairing asked for. Kiroshi loaded with retention finished and the service saved as Desktop's frontend |
| Threads and conversation | `resume-thread`, `worktree-launch`, `switch-while-streaming`, `answer-question`, `answer-approval`, `sidebar-search` | The same history, controls and focus; the thread details panel; a long turn streaming in a new worktree while switching threads; the question's choices and answer; one approval answered, the other still waiting; search results |
| Files, diff and feedback | `review-file`, `diff-feedback` | The file picker and preview, the right panel's launcher, the diff's lines, the line comment's chip and the sent message carrying `greeting.ts L2` |
| Terminal, preview, Git and the paired server | `terminal-test`, `browser-preview`, `git-and-remote` | The configured Ctrl+G opened the terminal with focus in it and the project's test exited 0; the preview loaded the page; a new branch in the paired server's project, and its terminal ran there |
| Reload and restore | `reload-and-return`, `native-restore` | View → Reload kept the route, the draft, the running turn and the waiting approval. View → Restore Bundled Frontend (Kiroshi) and View → Reload (bundled) both ended on the bundled frontend with no saved custom frontend, the same route, draft, threads, approval, branch and paired server, and Ctrl+G still working |
| Shortcuts, conditional features and layout | `shortcuts`, `settings-and-pages` | Eight default shortcuts open the same views with focus in the same place; all 27 settings routes, the four top-level pages and the command palette show the same text, controls and their state, so the same conditional features; the regions sit in the same place |
| Identity | `identity-surfaces` and every surface | See below |

Each step compared the arms' facts after removing ids, clock and elapsed times, host names and the random part of a worktree's name, and setting aside the app's name and Kiroshi's notice row. Maintenance and the usage page were compared without their figures. Settings → Diagnostics was compared by its text and sections, because it shows the machine's live processes, samples and server traces. In three earlier complete runs those contents differed between arms in ways that had nothing to do with the frontend: figures at `c5c718d`, resource samples at `e4a1615`, process rows at `c6cd8d8`. Those runs otherwise matched; under the final rules each settles to 18 of 18.

Document loads, from the trigger to the usable check:

| Load | Bundled | Kiroshi |
| --- | --- | --- |
| Switch (Kiroshi: first selection; bundled: Reload) | 3.2 s | 6.5 s |
| View → Reload | 3.1 s | 3.1 s |
| Restore (Kiroshi) or Reload (bundled) to the bundled frontend | 3.1 s | 3.6 s |

Kiroshi's first selection took about twice as long as a bundled reload; it is the first time this profile fetches the build from the service. Later reloads took the same time. In the three earlier complete runs the same loads took 6.5–6.6, 3.1 and 3.3–3.5 seconds.

#### Identity

Across the 70 surfaces Kiroshi showed, every mention of T3 Code, or of T3 alone, is text the bundled frontend shows in the same place. Each is reviewed against a reason in the [branding review](../../derivation/branding-review.json):

- `author`: the heading over replies the server sends.
- `service`: T3 Connect, its guest links, the MCP server, device previews, triage and usage.
- `desktop`: notifications while Desktop is open, pull request links opening in Desktop, and Diagnostics' "T3 system footprint".
- `server`: the local server, the server's `~/.t3` folder and a server trace.
- `project`: data handling, the dependencies' notices and the T3 team.

[`identity-review.json`](identity-review.json) lists each context with its source.

Kiroshi names itself in the window title (`Kiroshi (Beta)`), in the sidebar, in Appearance's default theme, in About → Legal and on the not-found page. The sidebar's home link reads `Kiroshi unofficial`, with the full notice as its title, on 69 of the 70 surfaces. About → Legal also shows the full notice. The only surface without the notice is the full-page `#/welcome` route, which has no sidebar. Opened after onboarding it shows the agent setup page, titled `Kiroshi (Beta)`.

One inherited name needs a ruling; see below.

### Extension points with no plugins

These ran from build folders, before signed serving, at the revisions they were reviewed:

- The [sidebar extension check](https://github.com/wyrd-company/kiroshi/pull/15) passed 9 of 9 steps at `952c572`. It compared controls, row order, thread shortcuts and keyboard focus with the stock reference before enabling and after unloading the fixture ([results](https://assets.wyrd.foo/kiroshi/pr-15/sidebar-results.json)).
- The [thread panel check](https://github.com/wyrd-company/kiroshi/pull/13) passed 16 of 16 production steps with no plugins, comparing the details controls, keyboard actions, resize, reload and focus with the bundled frontend, at `50bce17`.

### Transition check parts from the signed Desktop check

Run 10 at `0c5045525cade9f6aea0beb9ba912ad619110aa4`, the run the [signed delivery review](https://github.com/wyrd-company/kiroshi/pull/19#pullrequestreview-6397897821) approved, is the latest full run. Only four documents changed between it and the merged `9b79fc8`.

| Part | Result | What it shows |
| --- | --- | --- |
| `desktop-start`, `first-selection`, `signed-assets` | Passed | Bundled start with the service up and down, selection on loopback with no prompt and no Kiroshi sign-in, the same bridge and addresses, the configuration asset and a signed bundle under Desktop's policy |
| `service-outage` | Passed | 38 steps: every unopened settings page, the other pages, a new thread, the terminal opened before the outage and a new one, a file, the diff, the browser preview and a Git action, in the same document; the running terminal command and turn continued |
| `fresh-loads`, `bundled-recovery` | Passed under the decision of 2026-12-15 and the epic's crash ruling of 2026-12-17 | Reload, Force Reload, Ctrl+R and the stock reload action reach Desktop's unavailable page during a full outage and come back on the route with the work intact; a renderer crash lands on a new draft as the bundled frontend does; both bundled return paths keep the work |
| `same-version-restart`, `same-version-promotion`, `rollback`, `failed-promotion`, `repeated-loads` | Passed under the decision of 2026-12-17 | 21 handovers in order, watch accepted 109–168 ms after release; nine cached restart, promotion and rollback cycles in one profile; a promotion that cannot listen leaves everything as it was |
| `tampering-and-origins` | Passed | Tampered bundle and document, public and path origins, other origins and hosts, and requests without Desktop's challenge are refused |
| `watch-reconnect`, `private-https` | Pending decision | Desktop reloads the window once by itself after a watch ends (1.1 s), stalls (39.0 s) or the HTTPS path is blocked for 60 s, with the work intact |
| `identity-change` | Pending decision | Another key at the saved address: Reload reaches the unavailable page after 30.4 s and choosing the service again in the same session is refused |
| `at-use` | Pending decision; two groups deferred | 14 first uses during an outage fail within their feature and work after the service returns |
| `measurements` | Pending decision | Startup and memory, below |
| `sign-in` | Deferred | The signed-out sign-in form and origin match the bundled frontend; completing sign-in is deferred |

Startup and memory, medians of five cold starts each, from run 10:

| Variant | DOM ready | Visible | JS heap | Renderer PSS | Signed requests |
| --- | --- | --- | --- | --- | --- |
| Bundled frontend | 2310 ms | 2408 ms | 87.5 MB | 261 MiB | none |
| Stock reference, signed | 2355 ms | 2461 ms | 73.6 MB | 255 MiB | 140 |
| Kiroshi, signed | 2113 ms | 2238 ms | 117.4 MB | 354 MiB | 796 |
| Kiroshi without retention | 2095 ms | 2205 ms | 69.5 MB | 275 MiB | 143 |

Retention costs 47.9 MB of JavaScript heap, 79 MiB of renderer memory and 653 signed requests per cold start; startup time is within the bundled frontend's.

## Open items

### Blocks acceptance

- **Repeated watch stalls.** After repeated watch stalls on a stable identity, Desktop showed its unavailable page instead of recovering ([issue 20](https://github.com/wyrd-company/kiroshi/issues/20)); a recovery regression against stock. Its fix and proof belong to the repeated-stall task. This checkpoint includes that task's repeated-stall part and full signed check results at its merged head once it lands, and stays unaccepted until then.
- **No parity mismatch.** The stock comparison found none to trace to a fix.

### For the operator's judgment

Recorded outcomes no decision covers yet:

- First use during an outage of 14 asset groups in X11 (terminal, terminal font preview, PDF, Word, EPUB, SQLite, TIFF, CSV, fonts for other scripts, the open-source notices, a HEIC paste, read aloud's speech rules, voice input and notification sounds) and both capture sounds under Wayland: each fails within its feature and works once the service returns.
- Read aloud with system voices on Linux needs Chromium's `--enable-speech-dispatcher`, which every signed check launch passed; a default install lists no voices.
- The single automatic reload after a watch ends, stalls or the private HTTPS path is blocked (`watch-reconnect`, `private-https`).
- Recovery from another key at the saved address (`identity-change`).
- The cost of retention: 79 MiB of renderer memory, 47.9 MB of heap and 653 requests per cold start.
- **The T3 Chat theme.** Stock Appearance offers a theme named T3 Chat, styled after T3 Tools' T3 Chat (`T3_CHAT_THEME` in the release's `packages/shared/src/themePalettes.ts`), and Kiroshi keeps it unchanged. It names and imitates another T3 product rather than referring to T3 Code factually, and the branding review, which looks for T3 Code, does not cover it. Keep it as an inherited stock theme, or rename or drop it in Kiroshi? Recommendation: keep it until the operator decides, since removing a stock theme is itself a difference from stock.
- **No notice on the welcome page.** The full-page `#/welcome` route shows Kiroshi's title but no unofficial-build notice, because it has no sidebar. A new user meets that page in the bundled frontend before choosing Kiroshi, and the splash shows the notice on every load. Recommendation: accept as it is.

### Deferred to final acceptance

The operator moved three checks to final acceptance on the exact integrated candidate on 2026-12-17. They are not established here, by the signed-out comparison or by the Linux runs:

- completing stock T3 Connect sign-in in Kiroshi without Kiroshi authentication;
- the signed-in MCP dialog's app images;
- device preview frames in a supported iOS Simulator on a Mac with Xcode.

## Not established by this checkpoint

- **Platforms.** Linux x64 only, in Docker under Xvfb with X11, as above. macOS and Windows Desktop are not run; Wayland only for the capture sounds trial.
- **Accounts and providers.** Both arms stay signed out of T3 Connect. Turns use the stock `Replay (dev)` agent, so Codex, Claude and other providers, and anything that needs their accounts, are not exercised.
- **Git.** The Git action is creating and switching to a branch in the paired server's project. Commit message generation, push and pull requests need a text generation provider or a GitHub account and are not exercised.
- **Pointer and window.** Pointer drag in the sidebar and window resizing are not part of the comparison; the extension point checks above cover row order, keyboard and resize at their revisions.
- **Conditional text.** The star prompt, the linked prompt's hidden-character notice and the label a browser session reports are reviewed from source only.
- **Release.** v0.1.16 is the reference release. Shipment requires the latest stable Desktop at candidate refresh, with this comparison repeated there; cross-release transitions belong to their own task and are not part of this checkpoint.
- **Repeated stalls.** Not re-measured here; see the blocker above.
