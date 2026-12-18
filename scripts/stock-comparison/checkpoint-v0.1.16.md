# Signed Desktop checkpoint: v0.1.16 with plugins off

This is the evidence index for the signed Desktop checkpoint of the [stock UI and plugin MVP](https://github.com/wyrd-company/kiroshi/issues/3): base Kiroshi of T3 Code v0.1.16, served signed by the [Kiroshi service](../../packages/service/README.md) to unmodified Desktop v0.1.16, with no plugins, compared with that Desktop's bundled frontend. It gathers what establishes stock behavior on the integrated base `0b2c2d0` (with the Rose preset rename and the repeated-stall watch reset), what is still open, and what this checkpoint does not establish, for final acceptance.

**Status: not accepted.** Engineering work on the integrated base `0b2c2d0` is complete. With plugins off, Kiroshi matched the bundled frontend on every step of the [stock comparison at `096292a`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/096292a/report.md): 18 of 18 steps with the same facts, 100 of 100 checks across both arms passed, 0 unreviewed T3 mentions, and 0 unexpected surfaces without an unofficial-build notice. Engineering merge grants no acceptance: the operator acceptance hold remains in force for [issue 20](https://github.com/wyrd-company/kiroshi/issues/20), the open operator judgments below, and the three checks deferred to the exact final candidate.

## Inputs and platform

| Input | Value |
| --- | --- |
| Release input | [`release-inputs/v0.1.16.json`](../../release-inputs/v0.1.16.json): tag `v0.1.16` at `64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`, Desktop and server `0.1.16` |
| Integrated epic base | `epic/kiroshi-mvp` at `0b2c2d0e1f52571c0cb50734f8a3b4976319f259` (includes Rose preset rename `1b151abc17d4364d914e18432069616fae551e28` and repeated-stall watch reset `4dd4845f41c49a1b7c33f768fb16398f63b38e3a` / `0b2c2d0`) |
| Kiroshi build | Clean build at `1b151abc17d4364d914e18432069616fae551e28`, whose 13 build input trees match `0b2c2d0` and `096292a`. 2036 files, listing `3dd794e56efb6c7d5008f6a3b8ca9e68ff89913c1e7db3786ae8c94688f06204`, canonical sha256 `e10cece6a519e6019f2c8cf4624e2d05504f3b0b4cf59b475116d82c06817da9`. Source difference tree `39f7ae6e29ec7ed605fa5131495464381f640094`, patch sha256 `e463577f7b3373c4f4d7fd67ead9a4ad785bb5d1198823caee614517e20ef794` |
| Desktop | `T3-Code-x86_64.AppImage`, 268346291 bytes, sha256 `a2ac3008b3335247ec097d3e09d08caf43ce7187fd40f46f930f0d4e4313c8de`, matching GitHub's asset digest and the size and SHA-512 in [`latest-linux.yml`](https://github.com/pingdotgg/t3code/releases/download/v0.1.16/latest-linux.yml) version 0.1.16 |
| Server | `t3-0.1.16-linux-x64.tar.gz`, 199321355 bytes, sha256 `f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca`, matching the release's `SHA256SUMS` |
| Desktop image | `ksc9-signed2:0.1.16` (`sha256:b6f3d94228b3126d592936b70c5bacf9ce5b6f354b6cbcaa3ad769ba88e19ef3`), the [signed check image](../signed-check/Dockerfile) on the [Desktop check image](../desktop-check/Dockerfile), labelled with both digests above |
| Service | `packages/service` at `0b2c2d0` (identical to `096292a`) in `node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5`, loopback origin `http://127.0.0.1:3780` |
| Platform | Linux x64 in Docker 29.10.1: Xvfb at 1440×900, openbox, X11, a fresh profile per run, automatic updates off. Node.js 26.14.0 runs the checks |

## Results

| Evidence | What it establishes | Result |
| --- | --- | --- |
| Upstream checks on the changed source | Clean build at `1b151ab` (same build inputs as `0b2c2d0`) passed `desktop-version`, `typecheck`, `boot`, and 3943 unit tests in 369 files. Browser tests (946 tests in 226 files) passed at `9b79fc8` (pre-Rose, differing only in the 1-line `Rose` label) | Passed (`browser` not re-run after `1b151ab`) |
| Upstream CI for the release commit | GitHub Actions at `64fe9a6`: 69 succeeded, 28 skipped, none failed of 97 | Passed |
| [Review of the source difference](#the-source-difference) | Every change (103 changes across 57 files) and where it reaches a user | Reviewed; no stock path changes with no plugins |
| [Stock comparison at `096292a`](#the-stock-comparison) | The acceptance scenario in matched bundled and Kiroshi Desktop on integrated `0b2c2d0` (Rose + watch reset); earlier [`367bb27`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/report.md) report kept | Passed: 18/18 steps equal, 100/100 checks passed, 0 unreviewed mentions, Welcome sole notice exception |
| [Extension points with no plugins](#extension-points-with-no-plugins) | Sidebar, page, details widget, field and right panel tab against the stock reference | Passed at their revisions |
| [Full signed Desktop check at `4dd4845`](https://assets.wyrd.foo/kiroshi/pr-23/repeated-stalls/full-4dd4845-attempt-1/report.md) (settled at `0b2c2d0`) | All 22 parts on the `1b151ab` builds and `4dd4845` reset service: outage, first use, handovers, private HTTPS, tampering, identity change, repeated stalls (24 stalls across loopback and HTTPS, 96/96 valid timing comparisons, 24/24 TCP resets proven), startup and memory | Pending decision: 15 passed, 6 pending decision, 1 deferred, 0 failed, 0 blocked (parity with [run 10](https://assets.wyrd.foo/kiroshi/pr-19/signed-check/0c50455/report.md)) |
| [Capture sounds under Wayland at `f9c7825`](https://assets.wyrd.foo/kiroshi/pr-23/repeated-stalls/wayland-f9c7825/report.md) | SnapShots' two sounds at first use and after recovery on the `1b151ab` build (`3dd794e56efb…`); earlier [`c093e22`](https://assets.wyrd.foo/kiroshi/pr-19/wayland-capture/c093e22/report.md) kept | Pending decision: 4 of 5 |
| [Independent recovery review at `0b2c2d0`](https://github.com/wyrd-company/kiroshi/pull/23#pullrequestreview-6410150962) | High-risk independent approval of the `4dd4845` / `0b2c2d0` watch reset, with independent loopback replay (12/12 stalls, 48/48 valid comparisons, 12/12 resets within 1 ms, 0 fallbacks) and full-run trace audit | Engineering approved at `0b2c2d0`; [issue 20](https://github.com/wyrd-company/kiroshi/issues/20) stays open for operator acceptance |

### The source difference

The build applies 103 changes to 57 files: 24 files Kiroshi adds (the extension contract, the host, the sidebar views and `NOTICE.txt`), six replaced icons and the web app manifest, and edits to 26 stock files. [`changed-surfaces.mjs`](changed-surfaces.mjs) names, for every change, the surface it reaches and what compares that surface with stock; its test fails when a change has no entry.

With an empty registry, every edit to a stock file keeps the stock path, as read from the patch:

- **Sidebar and router.** `Sidebar.tsx` projects the thread list through the field controls only when a field groups or filters; with none, `fieldProjection` is false and the stock order, search results and folder rows are used. The widget region renders no widget. The router adds `/kiroshi/$` under the chat layout, a path stock does not use.
- **Right panel and details.** The launcher adds plugin tabs only when the registry has them, so `canAddSurface` is the stock value. `stockPanelTabsFirst` returns the state unchanged without plugin tabs, and `withKiroshiPanelStorage` returns the stock stored value when nothing was saved under the Kiroshi key. The details panel renders no widget.
- **Startup.** `index.html` adds the stylesheet fallback listener, the build data and the Desktop release check before the stock bootstrap. `main.tsx` starts the runtime with the stock startup promise.
- **Identity and notices.** The window title, the display name, the splash, the sidebar's name and mark, standalone pages, the welcome, the read aloud preview, the star prompt, the linked prompt notice, the startup error page, the default theme's name (`Kiroshi`), the inherited `t3-chat` preset's display name (`Rose`, added by `identity/rose-theme-label` in `1b151ab` while retaining id `t3-chat` and stock light/dark colors), and the web client's label reflect Kiroshi; the notice appears on the splash, the sidebar, Settings → About → Legal and the startup error page. `APP_DISPLAY_NAME` no longer takes Desktop's injected display name; it forms `Kiroshi` with the stage label, which the comparison shows as `Kiroshi (Beta)` where the bundled frontend shows `T3 Code (Beta)`.

These changes reach no surface this comparison can show, and are covered elsewhere: the icons and web app manifest (the build's identity checks), the startup error page (the outage check's failed start and the version check), the star prompt, the hidden-character notice of linked prompts and the label a browser session reports to its server (the branding review). `bundledDev.test.ts` is an upstream test.

### The stock comparison

[`compare.mjs`](compare.mjs) ran at `096292a51141827afbf2e06344b9d6bc2fec781b` (on integrated `epic/kiroshi-mvp` `0b2c2d0`) from 14:47 to 14:57 UTC on 2026-12-18, under the host's exclusive Desktop lock: [report](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/096292a/report.md), [observations](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/096292a/results.json), [log](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/096292a/run.log), and each arm's screenshots and native actions under [`bundled/`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/096292a/bundled/actions.jsonl) and [`kiroshi/`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/096292a/kiroshi/actions.jsonl). The earlier pre-Rose/pre-recovery run at [`367bb27`](https://assets.wyrd.foo/kiroshi/pr-21/stock-comparison/367bb27/report.md) remains published unchanged for audit history. Both arms started from fresh profiles in the bundled frontend, with the same project, a paired second server, Ctrl+G added for the terminal in Settings → Keybindings, the stock `T3 Chat` (`t3-chat`) theme selected in Settings → Appearance, a finished thread and two waiting approvals. Then the Kiroshi arm chose the loopback service (serving the `1b151ab` Rose build from `0b2c2d0`'s recovery service) and the bundled arm reloaded.

| Area | Steps | What both arms showed and kept |
| --- | --- | --- |
| Connection and saved theme | `switch-frontend` | The same route, desktop bridge and backend address; the paired server still listed with no second pairing; no Kiroshi sign-in or pairing asked for. Kiroshi loaded with retention finished and the service saved as Desktop's frontend. The existing bundled `t3-chat` theme selection survived the switch into Kiroshi as active `Rose` in all five Appearance contexts (with zero residual `T3 Chat` preset strings) and identical computed light and dark colors (`--background`, `--foreground`, `--primary`, `--sidebar`) before returning to the default theme |
| Threads and conversation | `resume-thread`, `worktree-launch`, `switch-while-streaming`, `answer-question`, `answer-approval`, `sidebar-search` | The same history, controls and focus; the thread details panel; a long turn streaming in a new worktree while switching threads; the question's choices and answer; one approval answered, the other still waiting; search results |
| Files, diff and feedback | `review-file`, `diff-feedback` | The file picker and preview, the right panel's launcher, the diff's lines, the line comment's chip and the sent message carrying `greeting.ts L2` |
| Terminal, preview, Git and the paired server | `terminal-test`, `browser-preview`, `git-and-remote` | The configured Ctrl+G opened the terminal with focus in it, the project's test exited 0 and both arms captured and asserted the TAP summary (`# tests 1`, `# pass 1`, `# fail 0`); the preview loaded the page; a new branch in the paired server's project, and its terminal ran there |
| Reload and restore | `reload-and-return`, `native-restore` | View → Reload kept the route, the draft, the running turn and the waiting approval. View → Restore Bundled Frontend (Kiroshi) and View → Reload (bundled) both ended on the bundled frontend with no saved custom frontend, the same route, draft, threads, approval, branch and paired server, and Ctrl+G still working |
| Shortcuts, conditional features and layout | `shortcuts`, `settings-and-pages` | Eight default shortcuts open the same views with focus in the same place; all 27 settings routes, the four top-level pages and the command palette show the same text, controls and their state, so the same conditional features; the regions sit in the same place |
| Identity | `identity-surfaces` and every surface | All five Rose preset contexts verified in Appearance with zero residual `T3 Chat` preset strings; factual T3 Code and T3 references preserved and reviewed; Welcome verified as the sole notice exception (see below) |

Each step compared the arms' facts after removing ids, clock and elapsed times, host names and the random part of a worktree's name, and setting aside the app's name, the five intentional Rose preset contexts in Appearance (without masking factual account or service references to T3 Chat), and Kiroshi's notice row. Maintenance and the usage page were compared without their figures. Settings → Diagnostics was compared by its text before the first section and the sections it shows, because it displays the machine's live processes, samples and server traces.

Document loads at `096292a`, from the trigger to the usable check and first visible sidebar frame:

| Load | Bundled (DOM / visible) | Kiroshi (DOM / visible) |
| --- | --- | --- |
| Switch (Kiroshi: first selection; bundled: Reload) | 3175 ms / 3287 ms | 6567 ms / 6663 ms |
| View → Reload | 3082 ms / 3187 ms | 3131 ms / 3238 ms |
| Restore (Kiroshi) or Reload (bundled) to the bundled frontend | 3230 ms / 3344 ms | 3532 ms / 3639 ms |

Kiroshi's first selection took about twice as long as a bundled reload; it is the first time this profile fetches the build from the service. Later reloads matched.

#### Earlier discrepancies and how they were settled

- **Missing terminal summary (`367bb27`):** `terminal-test` previously recorded `testSummary: []` because `node --test` defaulted to the `spec` reporter instead of TAP (`# tests`, `# pass`, `# fail`). Fixed at `096292a` by running `--test-reporter=tap` and asserting `# tests 1`, `# pass 1`, `# fail 0` in both arms; verified live at `096292a`.
- **Diagnostics and volatile views (`c5c718d`, `e4a1615`, `c6cd8d8`):** Three earlier complete runs differed between arms only in live machine figures, Diagnostics resource history sampling, or per-process rows unrelated to the frontend. Each re-settles to 18 of 18 under `volatileView` and `diagnosticsView`. Earlier debug trial 2 also exposed post-reload sidebar settling timing (addressed by `settledSidebar`), branch button selector scoping, and clock-time normalization.
- **Inherited T3 Chat preset (`367bb27`):** Escalated to the operator because Kiroshi inherited the five `T3 Chat` preset strings in Appearance. On 2026-12-17 the operator directed renaming the preset while retaining its palette; Rose merged at `1b151ab` and is verified across all five contexts and existing `t3-chat` selections at `096292a`.
- **Welcome route notice (`367bb27`):** Escalated because `#/welcome` has no sidebar and therefore no unofficial-build notice. On 2026-12-17 the operator approved keeping `#/welcome` unchanged; `identityAudit` now enforces it as the sole approved exception.
- **Repeated-stall recovery runs (kept public in [PR 23's evidence index](https://assets.wyrd.foo/kiroshi/pr-23/repeated-stalls/README.md)):** Original `303249e` and base `9b79fc8` failed on the fifth stall with Desktop's unavailable page after 30 s socket-pool exhaustion. Round 2's independent loopback replay at `186ee3b` had one unexplained 13 ms vs 12 ms healthy second-session probe miss on stall 8 (no host CPU sampler). Round 2's full check at `27c3428` failed HTTPS stall 8 native Reload (3103 ms vs 2854 ms) during host CPU saturation at the 05:25 mark, had a 3597 ms first healthy loopback Reload that loosened the loopback limit to 7194 ms, and showed a non-recurring 16% cold-start delta. Round 3's full attempt 1 at `848507e` (under timing validity rule v1) had a valid failure on HTTPS stall 10 automatic reload (3865 ms vs 2240 ms) caused by a lingering given-up HTTPS stream that closed 68 s late; fixed in `4dd4845` by resetting the given-up watch's TCP connection. All earlier failures and the unexplained `186ee3b` probe remain public and open for operator review at acceptance.

#### Identity

Across the 70 surfaces Kiroshi showed at `096292a`, every mention of T3 Code, or of T3 alone, is text the bundled frontend shows in the same place. Each is reviewed against a reason in the [branding review](../../derivation/branding-review.json):

- `author`: the heading over replies the server sends.
- `service`: T3 Connect, its guest links, the MCP server, device previews, triage and usage.
- `desktop`: notifications while Desktop is open, pull request links opening in Desktop, and Diagnostics' "T3 system footprint".
- `server`: the local server, the server's `~/.t3` folder and a server trace.
- `project`: data handling, the dependencies' notices and the T3 team.

[`identity-review.json`](identity-review.json) lists each context with its source and removes the five former `T3 Chat` preset questions so any reversion back to `T3 Chat` fails the audit as unreviewed. All five Rose preset contexts (`Rose`, `Use Rose light mode`, `Use Rose dark mode`, `Use Rose theme`, `Duplicate Rose`) are explicitly asserted in both `switch-frontend` and `identity-surfaces` with zero residual `T3 Chat` preset strings, while factual T3 Code / T3 references stay untouched.

Kiroshi names itself in the window title (`Kiroshi (Beta)`), in the sidebar, in Appearance's default theme, in About → Legal and on the not-found page. The sidebar's home link reads `Kiroshi unofficial`, with the full notice as its title, on 69 of the 70 surfaces. About → Legal also shows the full notice. The sole surface without the notice is the full-page `#/welcome` route (`identity-surfaces (welcome route)`), which has no sidebar and is enforced as the only operator-approved exception (2026-12-17 decision).

### Extension points with no plugins

These ran from build folders, before signed serving, at the revisions they were reviewed:

- The [sidebar extension check](https://github.com/wyrd-company/kiroshi/pull/15) passed 9 of 9 steps at `952c572`. It compared controls, row order, thread shortcuts and keyboard focus with the stock reference before enabling and after unloading the fixture ([results](https://assets.wyrd.foo/kiroshi/pr-15/sidebar-results.json)).
- The [thread panel check](https://github.com/wyrd-company/kiroshi/pull/13) passed 16 of 16 production steps with no plugins, comparing the details controls, keyboard actions, resize, reload and focus with the bundled frontend, at `50bce17`.

### Transition check parts from the signed Desktop check

The integrated full signed Desktop check at [`4dd4845`](https://assets.wyrd.foo/kiroshi/pr-23/repeated-stalls/full-4dd4845-attempt-1/report.md) (attempt 1 of 3, with the matching [`f9c7825` Wayland capture-sounds trial](https://assets.wyrd.foo/kiroshi/pr-23/repeated-stalls/wayland-f9c7825/report.md), settled again at [`0b2c2d0`](https://assets.wyrd.foo/kiroshi/pr-23/repeated-stalls/review-round-4/release/reassess-full-4dd4845-attempt-1-at-0b2c2d0.log)) is the latest full run on the `1b151ab` builds and merged recovery service. It achieved exact parity with [run 10 at `0c50455`](https://assets.wyrd.foo/kiroshi/pr-19/signed-check/0c50455/report.md) across all 21 earlier parts and their 31 distinct decision items, improved `watch-reconnect`'s open watch count from 2 to 1, and passed all measured criteria of `repeated-stalls`. Independent high-risk review approved `0b2c2d0` ([review](https://github.com/wyrd-company/kiroshi/pull/23#pullrequestreview-6410150962)) after an independent loopback replay (12/12 stalls, 48/48 valid comparisons, 12/12 TCP resets within 1 ms before the next page request at +6–14 ms, 0 fallbacks, 29 timed rows, 24/24 route landings, intact work and trust) and full-run trace correlation (24/24 resets proven).

| Part | Result | What it shows |
| --- | --- | --- |
| `desktop-start`, `first-selection`, `signed-assets` | Passed | Bundled start with the service up and down, selection on loopback with no prompt and no Kiroshi sign-in, the same bridge and addresses, the configuration asset and a signed bundle under Desktop's policy |
| `service-outage` | Passed | 38 steps: every unopened settings page, the other pages, a new thread, the terminal opened before the outage and a new one, a file, the diff, the browser preview and a Git action, in the same document; the running terminal command and turn continued |
| `fresh-loads`, `bundled-recovery` | Passed under the decision of 2026-12-15 and the epic's crash ruling of 2026-12-17 | Reload, Force Reload, Ctrl+R and the stock reload action reach Desktop's unavailable page during a full outage and come back on the route with the work intact; a renderer crash lands on a new draft as the bundled frontend does; both bundled return paths keep the work |
| `same-version-restart`, `same-version-promotion`, `rollback`, `failed-promotion`, `repeated-loads` | Passed under the decision of 2026-12-17 | 21 handovers in order; nine cached restart, promotion and rollback cycles in one profile; a promotion that cannot listen leaves everything as it was |
| `tampering-and-origins` | Passed | Tampered bundle and document, public and path origins, other origins and hosts, and requests without Desktop's challenge are refused |
| `watch-reconnect`, `private-https` | Pending decision | Desktop reloads the window once by itself after a watch ends, stalls (1 watch held on service after stall, vs 2 in run 10) or the HTTPS path is blocked for 60 s, with the work intact |
| `repeated-stalls` | Pending decision | 12 consecutive stalls per origin (6 paused heartbeats, 6 60-second network blocks) on loopback HTTP and private HTTPS: 96/96 timing comparisons valid and passing, automatic reload DOM 0.95–1.27 s / visible 1.07–1.41 s, native Reload DOM 0.98–1.49 s / visible 1.09–1.67 s, probes 5–8 ms, 48/48 route landings, 59 timed document rows, 1 watch after first and last stall, 24/24 given-up watches ended by TCP reset within ~1 ms (`ERR_CONNECTION_RESET`) with 0 fallbacks, second session undisturbed (same address on loopback, separate container on HTTPS), trust and work intact. Pending only on the two existing `watch-reconnect-reload` judgments |
| `identity-change` | Pending decision | Another key at the saved address: Reload reaches the unavailable page after 30.4 s and choosing the service again in the same session is refused |
| `at-use` | Pending decision; two groups deferred | 14 first uses during an outage fail within their feature and work after the service returns; Wayland capture sounds (`f9c7825`, 4 of 5) fail with 502 at first use during outage and play after return |
| `measurements` | Pending decision | Startup and memory, below |
| `sign-in` | Deferred | The signed-out sign-in form and origin match the bundled frontend; completing sign-in is deferred |

Startup and memory, medians of five cold starts each, from the integrated `4dd4845` full check (all 20 cold starts valid under timing validity rule v1, every variant within 4% of run 10):

| Variant | DOM ready | Visible | JS heap | Renderer PSS | Signed requests |
| --- | --- | --- | --- | --- | --- |
| Bundled frontend | 2273 ms | 2386 ms | 69.2 MB | 253 MiB | none |
| Stock reference, signed | 2347 ms | 2462 ms | 69.7 MB | 255 MiB | 140 |
| Kiroshi, signed | 2161 ms | 2278 ms | 122.3 MB | 356 MiB | 796 |
| Kiroshi without retention | 2169 ms | 2274 ms | 102.1 MB | 290 MiB | 143 |

At `4dd4845`, retention adds 20.2 MB of JavaScript heap, 66 MiB of renderer PSS and 653 signed requests per cold start (compared with +47.9 MB heap, +79 MiB PSS and +653 requests in run 10 at `0c50455`); startup time stays within the bundled frontend's.

## Open items

### Acceptance hold

- **No open engineering regression or parity mismatch** at `0b2c2d0` / `096292a`. The repeated-stall watch reset (`4dd4845` / `0b2c2d0`) is merged and independently approved on `epic/kiroshi-mvp`, and the refreshed stock comparison passed 18/18 steps and 100/100 checks.
- **Acceptance remains held.** Engineering merge grants no acceptance. [Issue 20](https://github.com/wyrd-company/kiroshi/issues/20), every open operator decision below, and the three deferred checks on the exact final candidate all remain open and block acceptance.

### Open operator decisions and consequences

Each item below records measured outcomes or disclosed limits no operator ruling covers yet:

| Decision item | Measured state and limits | Consequence of accepting vs rejecting |
| --- | --- | --- |
| **Reconnect reloads and repeated-stall recovery scope** (`watch-reconnect`, `private-https`, `repeated-stalls`, [issue 20](https://github.com/wyrd-company/kiroshi/issues/20)) | Each watch end or stall triggers one automatic window reload (~1.0–1.4 s visible) with intact route, draft, running turn, approval and terminal in observed runs; unsaved keystrokes are not promised. Direct Linux connections reset given-up watches in ~1 ms. **Disclosed limits (inferred/untested):** (1) if a session has >30 s without confirmed delivery (or sleeps) and another Desktop at the same IP (NAT/proxy) opens a watch during that window, the service may end the first session's watch early (causing one extra reload; combined case not run, 15 s recovery interval after resumed delivery); (2) blocked-path detection reads Linux `/proc/net/tcp` on direct connections only, so non-Linux service hosts, TLS-terminating proxies and network devices that drop TCP resets are not protected against network stalls; (3) earlier `186ee3b` unexplained 13 vs 12 ms probe miss and `27c3428` / `848507e` failures stay public. Recovery scope is frozen pending a reproducible functional failure. | **Accept:** ships Linux direct-connection watch reset with the documented reload behavior, shared-address early-reload caveat, and manual bundled-recovery fallback (`packages/service/README.md`) for untested topologies. **Reject:** reopens recovery scope (requires protocol/client changes, upstream Desktop fixes, or restricting supported deployments). |
| **First use during an outage** (`at-use`, Wayland capture sounds) | 14 asset groups in X11 (terminal, terminal font preview, PDF, Word, EPUB, SQLite, TIFF, CSV, fonts for other scripts, open-source notices, HEIC paste, read-aloud speech rules, voice input, notification sounds) and both SnapShots capture sounds under Wayland fail within their own feature if first opened while the service is down, and recover once the service returns. | **Accept:** accepts localized feature failure during a service outage for assets fetched on demand rather than retained at startup. **Reject:** requires retaining more assets at startup (increasing startup memory and requests) or accepting offline degradation differently. |
| **Linux read-aloud system voices switch** | Every signed-check Linux launch passed `--enable-speech-dispatcher` (13363 system voices listed vs 0 on a default install). | **Accept:** accepts that Linux system voices require the upstream Chromium switch (matching stock Desktop on Linux). **Reject:** requires documenting or changing Linux voice expectations. |
| **Changed-key recovery** (`identity-change`) | When a different signing key serves the saved address, Desktop rejects it, native Reload reaches the unavailable page after 30.4 s, and reselecting the service in the same session is refused until Desktop restarts and the user approves the new fingerprint (`packages/service/README.md`). | **Accept:** ships with the documented restart-and-reselect recovery procedure. **Reject:** requires upstream Desktop changes or an alternative key-rotation design. |
| **Retention cost** (`measurements`) | Retaining 786 scripts and 4 stylesheets costs +20.2 MB JS heap, +66 MiB renderer PSS and +653 signed requests per cold start at `4dd4845` (+47.9 MB / +79 MiB / +653 in run 10), keeping startup time within bundled Desktop's. | **Accept:** keeps current retention list and memory/request footprint. **Reject:** requires trimming the retained set (increasing outage failures) or redesigning retention delivery. |

### Operator decisions already applied

- **2026-12-15:** Desktop's unavailable page is acceptable for a genuine fresh document request while no signing process listens, provided automatic recovery restores route and work.
- **2026-12-17 (handovers):** For service restart, promotion and rollback, a single automatic window reload and the brief unavailable page if someone presses Reload before Desktop accepts the replacement are acceptable with automatic recovery and intact work.
- **2026-12-17 (Rose):** Rename the inherited T3 Chat theme preset to `Rose` while retaining `t3-chat` and stock colors (implemented in `1b151ab`, verified across all five contexts and existing `t3-chat` selections at `096292a`).
- **2026-12-17 (Welcome):** Keep `#/welcome` unchanged with no added unofficial-build notice (verified as the sole exception at `096292a`).
- **2026-12-17 (deferrals):** Move the three checks below to final acceptance on the exact integrated candidate.
- **2026-12-18 (recovery scope freeze):** Freeze further recovery work at `4dd4845` / `0b2c2d0` unless a reproducible functional failure appears.

### Deferred to final acceptance

The operator moved three checks to final acceptance on the exact integrated candidate on 2026-12-17. They remain open and mandatory and are not established here, by the signed-out comparison or by the Linux runs:

- completing stock T3 Connect sign-in in Kiroshi without Kiroshi authentication;
- the signed-in MCP dialog's app images;
- device preview frames in a supported iOS Simulator on a Mac with Xcode.

## Not established by this checkpoint

- **Platforms.** Linux x64 only, in Docker under Xvfb with X11, as above. macOS and Windows Desktop are not run; Wayland only for the capture sounds trial.
- **Recovery deployments and real triggers.** Non-Linux service hosts, TLS-terminating proxies, network devices that drop TCP resets, multiple Desktops behind one address with the combined >30 s interruption early-reload scenario, and real sleep, VPN or network-change triggers are not exercised.
- **Upstream browser test suite at `1b151ab`.** The 946 upstream browser tests ran and passed at `9b79fc8`; the `1b151ab` build ran `desktop-version`, `typecheck`, `boot` and all 3943 unit tests, differing from `9b79fc8` only by the 1-line `Rose` preset label in `packages/shared/src/themePalettes.ts`.
- **Accounts and providers.** Both arms stay signed out of T3 Connect. Turns use the stock `Replay (dev)` agent, so Codex, Claude and other providers, and anything that needs their accounts, are not exercised.
- **Git.** The Git action is creating and switching to a branch in the paired server's project. Commit message generation, push and pull requests need a text generation provider or a GitHub account and are not exercised.
- **Pointer and window.** Pointer drag in the sidebar and window resizing are not part of the comparison; the extension point checks above cover row order, keyboard and resize at their revisions.
- **Conditional text.** The star prompt, the linked prompt's hidden-character notice and the label a browser session reports are reviewed from source only.
- **Release and sibling scopes.** v0.1.16 is the reference release. Shipment requires the latest stable Desktop at candidate refresh, with this comparison repeated there; cross-release transitions and combined transition suites and the Kiroshi extension sign-in service belong to their own pull requests and are not part of this checkpoint.
