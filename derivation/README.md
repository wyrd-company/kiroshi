# Base Kiroshi

Base Kiroshi is the stock T3 Code web app of one release with Kiroshi's identity, the notices the upstream license and trademark policy ask for, an extension runtime with an empty registry, and retention of the app's on-demand assets. It is built from a [release input](../release-inputs/README.md) by one command that starts from a clean checkout of the release every time. The [release routine](../docs/technical-designs/release-routine.yml) explains why it is built this way.

This folder holds everything Kiroshi changes in upstream source:

| Path | Holds |
| --- | --- |
| [`change-set.mjs`](change-set.mjs) | Every change, in the order the build applies it |
| [`web/kiroshi/`](web/kiroshi/) | Kiroshi's files in the web app: the host entry point and registry ([`runtime.ts`](web/kiroshi/runtime.ts)), retention ([`retention.ts`](web/kiroshi/retention.ts)), the Desktop release check ([`desktop-start.ts`](web/kiroshi/desktop-start.ts)), the name, notice and mark ([`brand.ts`](web/kiroshi/brand.ts)) and their components ([`identity.tsx`](web/kiroshi/identity.tsx)) |
| [`identity/`](identity/) | Files that replace stock files: the icons and web app manifest [`scripts/identity.mjs`](../scripts/identity.mjs) renders from the mark, and stand-ins for the stock T3 wordmark and app icon components |

The frontend extension contract in [`packages/frontend-extensions`](../packages/frontend-extensions/README.md) is copied into the build unchanged.

## Build it

You need the same tools as for the [stock reference](../release-inputs/README.md#build-the-stock-reference): Git, the exact Node.js version in the input's `toolchain.node` first on `PATH`, any recent pnpm, and about 10 GB of disk.

1. Check that every change still applies to the release, without building:

   ```sh
   node scripts/kiroshi-build.mjs check --input release-inputs/v0.1.16.json
   ```

   It runs the stock reference's release checks, then checks each change's location against the release and prints one `PASS` or `FAIL` line per change. It ends with the source difference's tree and patch digest, and `passed`. `task check` runs this check.

2. Build into a new or empty directory. Pass the stock reference of the same input to compare the outputs file by file:

   ```sh
   node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json --out <dir> --stock <stock dir>
   ```

   The default checks are `typecheck,boot,unit`: a type check of the changed web app with the release's own TypeScript, which covers Kiroshi's files and edits, and the stock reference's boot and unit checks. Add `browser` for the upstream browser tests. `--store <path>` reuses a pnpm package store and `--workers <n>` changes the default of four parallel workers.

3. Read `<dir>/report.md`. A passing build ends with `passed: Kiroshi v0.1.16` and exit code 0.

| Exit code | Meaning |
| --- | --- |
| 0 | Passed |
| 1 | The build, an output check or an upstream check failed |
| 2 | Invalid usage, release input or change set |
| 3 | A prerequisite was not met; nothing was built |
| 4 | An integration location is missing, ambiguous or incompatible; nothing was built |

The build fetches the tag into an empty directory, checks the release as the stock reference does, plans every change and stops with exit code 4 if any location fails, naming each failed change, its extension point where it has one, the upstream file and the reason. Otherwise it writes the changes, records the source difference, installs from the frozen lockfile and builds `apps/web` in the stock reference's clean environment. After the build it writes the list of on-demand assets into `index.html`, then checks the output:

- install and build changed no source file;
- `index.html` references its assets by origin-relative URLs;
- no output file is a protected upstream brand file, which means a stock file a change replaces for identity or any file in upstream's `assets/` folder, and no script, page or stylesheet draws the T3 wordmark;
- `NOTICE.txt` carries the unofficial-build statement and the release's own `LICENSE` text, and the title and web app manifest name Kiroshi;
- with `--stock`, the stock folder still matches the reference the release input records;
- the built document checks the Desktop release before importing the stock bootstrap. A Chromium check exercises the emitted document and entry module, including matching, mismatched and unreadable Desktop versions and browser startup. It runs even with `--checks none`, which controls only the upstream checks.

It then runs the upstream checks on the changed source and reads upstream CI for the release commit, as [Upstream CI](../release-inputs/README.md#upstream-ci) describes.

The output in `<dir>`:

| Path | Holds |
| --- | --- |
| `source/` | The checkout with the changes applied and staged, and its dependencies |
| `source/apps/web/dist/` | Base Kiroshi, the folder Desktop or the Kiroshi service serves |
| `kiroshi.patch` | The complete source difference against the release commit, binary files included |
| `dist.sha256` | The digest of every output file |
| `report.md`, `report.json` | The report, for people and for tools |
| `logs/` | The output of each command |

The report lists every change with its result, every changed file with its lines added and removed, the toolchain, the build environment, the output digests, the identity check, the retention list and the inventory of assets fetched at use. With `--stock` it compares the outputs by name and content with the output hashes removed, because a changed chunk renames every chunk that imports it. It lists apart the scripts that a heuristic finds differ only in minified names, which shift in every chunk that imports from a changed chunk: their tokens match exactly, strings, numbers and regular expressions included, except short names renamed one to one within the file. A rename can still change meaning, so such a file is a lead, not a proof. `kiroshi.patch` is the record of what changed; the comparison shows where the changes reached the output.

Two builds of the same input and change set produce the same source difference: the same changed tree and the same patch digest. The build never applies changes to a checkout it did not just create. `apply`, below, refuses a checkout with any change, so edits cannot accumulate.

## What the change set changes

Each change names its `purpose` and its `reason`. The kinds:

| Kind | Does | Fails with |
| --- | --- | --- |
| `edit` | Replaces an anchor, or inserts text before or after it, in an upstream file | `missing-file`, `missing-anchor`, `ambiguous-anchor` when the anchor does not occur exactly once |
| `replace` | Replaces a whole upstream file | `missing-file`, `changed-file` when its SHA-256 is no longer the recorded one |
| `add` | Adds a file from this repository | `target-exists` when upstream uses the path |
| `copy-tree` | Copies a folder of this repository | `target-exists` |
| `generate` | Writes a file a named generator produces, such as `NOTICE.txt` | `target-exists` |

A change that mounts an extension point also names `point` and `contractVersion`, and fails with `unknown-extension-point`, `incompatible-contract-version` or `invalid-contract-version` when the frontend extension contract's `checkIntegration` rejects them. Base Kiroshi mounts no extension point yet; the extension points arrive with their own changes.

### Desktop release check

The derivation stamps the release input’s exact version into the web app. On each document load in Desktop, Kiroshi reads `currentVersion` through `desktopBridge.getUpdateState()`. An exact match loads the stock bootstrap and the extension runtime. Another version opens a recovery page with both versions. A missing bridge in a Desktop document, a missing or blank version, a failed call or a call still waiting after five seconds opens the same page with **Unknown** for the Desktop version. The recovery page uses the startup error layout and offers **Restore Bundled Frontend**. If the bridge cannot restore from the page, Kiroshi points to **View → Restore Bundled Frontend** in the native menu and tells Linux and Windows users to press **Alt** to show the menu bar. A regular browser with no Desktop bridge starts the app as usual. If the stock bootstrap fails to load, Kiroshi offers **Reload** and, in Desktop, the native recovery instructions.

### Runtime and retention

The stock app's main module imports Kiroshi's runtime and starts it with the stock startup promise. The stock bootstrap stays unchanged, because an upstream test bundles it on its own. The runtime creates the extension registry with no plugin definitions, so every extension point is empty, and exposes `window.__KIROSHI__` for checks: the contract version, the number of contributions per extension point and the retention status.

Once the stock app has replaced its boot shell, the runtime retains every on-demand JavaScript chunk and stylesheet the build manifest lists for the window:

- Each chunk gets a `modulepreload` link. The browser fetches and compiles the module into the document's module map without running it, and a later dynamic import of the same URL takes the module from the map without a request. The stock preload helper sees the links and adds none of its own.
- Each stylesheet the window has not loaded yet is fetched as text and held without being applied. When the stock preload helper later fails to load that stylesheet, Kiroshi applies the held copy in a `<style>` element and stops the failure before the stock chunk guard, which would otherwise reload the window. The import then goes on as it would with the service up. Listeners on one target run in the order they were added, whatever their capture flag, so an inline script in `index.html` adds the listener before the bootstrap starts the chunk guard and hands each failure to the runtime.

Chunks that run only in workers, the entries of other documents and files loaded by URL are not retained in the window. The report's inventory lists everything the app still fetches when a feature first needs it, such as workers, WebAssembly, 3D models, fonts and sounds, with the features that use them.

Retention keeps the loaded document working. A new document request, such as Reload, still needs the service; see the [frontend transitions](../docs/technical-designs/frontend-transitions.yml).

### Identity and notices

Kiroshi distributes an unofficial build, so the [T3 Code trademark policy](https://github.com/pingdotgg/t3code/blob/v0.1.16/TRADEMARK.md) asks it to use its own branding, to say prominently that it is unofficial and to keep references to T3 Code factual. The change set:

- names the app Kiroshi in the window title, the splash screen, the sidebar's home link, standalone pages such as pairing, error and not-found pages, and the web app manifest, keeping the release channel the stock name shows;
- draws Kiroshi's mark wherever the stock app draws the T3 wordmark, shows a neutral glyph in place of the T3 Code app icon, and replaces the favicons and install icons;
- adds `NOTICE.txt` to the build with the unofficial-build statement, where the build came from, how Kiroshi refers to T3 Code, and T3 Code's MIT License as the release ships it, which the license asks every copy to carry;
- shows the unofficial-build statement where the app starts and where it is used: on the splash screen, on the startup error and Desktop recovery pages, as the first row of Settings → About → Legal, and in every window beside the sidebar's name, which reads `Kiroshi unofficial` and carries the full statement as the home link's description.

The default theme is named Kiroshi in Appearance; its `default` identifier and stock light and dark colors remain unchanged. The inherited T3 Chat preset is named Rose; its `t3-chat` identifier and stock light and dark colors remain unchanged, so saved selections continue to work. Checks catch a return to either stock label.

Where the stock app speaks as itself, Kiroshi uses its own name: the startup error page, the first-run welcome, the star prompt, the read-aloud preview, the notice about hidden characters removed from a linked prompt, and the client name a browser session reports to the server. The star prompt and the startup error page's bug report link still lead to T3 Code's repository, and say so.

Text that names T3 Code Desktop, T3 Code servers and T3 Connect stays as it is, because Kiroshi runs in unmodified T3 Code Desktop against T3 Code servers and those sentences describe them. [`branding-review.json`](branding-review.json) lists every line of the changed source that still names T3 Code, with the reason it stays: the Desktop app, a server, a T3 Code service, the author of server messages, the project, hosted pages Kiroshi never shows, the notice, and other factual references. `check` and `build` fail on a line the list does not hold and on a listed line that is gone, so a new release cannot add product copy unreviewed. A reviewed line that only some releases contain lists their tags in `releases`; a line without `releases` applies to every release. Translation catalogs are not scanned: they translate these lines, and a line Kiroshi changes has no translation, so it shows in English. Upstream's own third-party notices stay in `third-party-licenses.json`.

To change the mark, edit `KIROSHI_MARK_POLYGONS` in [`brand.ts`](web/kiroshi/brand.ts), run `node scripts/identity.mjs` and commit the regenerated files in [`identity/`](identity/). `scripts/identity.test.mjs` fails while they differ from the mark.

## Work on the changes

`apply` writes the change set into a clean checkout of the release commit, for running the app or its tests while you work:

```sh
git clone --branch v0.1.16 --depth 1 https://github.com/pingdotgg/t3code.git <checkout>
node scripts/kiroshi-build.mjs apply --input release-inputs/v0.1.16.json --checkout <checkout>
```

It refuses a checkout at another commit or with any change, and writes nothing when a location fails. If a write fails after planning passed, for example on a read-only file, it undoes every earlier write, carrying on past any step it cannot undo, then reports the write error, says whether the checkout is as it was or lists what could not be undone, and exits with 1. Start again from a clean checkout after changing the change set. `apply` leaves the retention list empty; `build` fills it in after the build.

To add or change a change:

1. Edit [`change-set.mjs`](change-set.mjs). Give the change an `id`, a `purpose` and a `reason`. Choose the smallest anchor that is distinctive in its file; the check fails when it is missing or occurs more than once, so a move upstream stops the build instead of editing the wrong place. Insert before or after an anchor rather than replacing stock code where you can.
2. Run `node scripts/kiroshi-build.mjs check --input release-inputs/v0.1.16.json`, then `node --test scripts/`.
3. Build with `--stock` and read the source difference and the output comparison in the report.
4. Run the outage check and the live Desktop check below on the build.

## Refresh the release input

When upstream publishes a release:

1. Write its release input as [Release inputs](../release-inputs/README.md) describes, and build and verify its stock reference and downloads with `scripts/stock-reference.mjs`.
2. Run `kiroshi-build.mjs check` with the new input. For each failed change, read the upstream difference at its file. Move the anchor to the same place in the new code, or, for `changed-file`, review the upstream change, update the replacement and record the new SHA-256. Never weaken an anchor to make it match. Where both releases contain the same distinctive text once, anchor there, so the earlier release keeps its source difference. Review each new or removed line the branding check reports.
3. Build with `--stock` and review the report: the source difference, the output comparison and the inventory of assets fetched at use, which lists new workers, WebAssembly or models.
4. Run the outage check and the live Desktop check, and compare their results with the previous release's. The [upgrade rehearsal](../scripts/upgrade-rehearsal/README.md) runs every step for each release with one command and shows how to recover.

## Check a build

The upstream bundled-dev test builds the derived document with the release entry, stock bootstrap and a synthetic React component in a miniature checkout. Its Node runner supplies a browser location and Vite's stylesheet hooks. The bundle itself initializes React refresh before its shared UI chunk runs, and the test verifies the component renders and the refresh registration hook exists.

### The on-demand asset check

[`scripts/outage-check/outage-check.mjs`](../scripts/outage-check/outage-check.mjs) compares a Kiroshi build with the stock reference of the same input in a browser. It needs Docker, a passing Kiroshi build with the boot check, which installs Chromium, the passing stock reference, and the server archive `stock-reference.mjs desktop` verified:

```sh
node scripts/outage-check/outage-check.mjs --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi dir> --stock <stock dir> \
  --server-archive <downloads>/t3-0.1.16-linux-x64.tar.gz --out <evidence> [--runs 3] [--steps <regex>]
```

`--steps` walks only the steps whose id matches, to try a change quickly; such a run always fails.

It checks that both builds passed, used the input and still match their listings, and that the archive is the verified one. It builds a server image from that archive, with the libraries and fonts T3's server browser needs, and for each build starts fresh containers with two unmodified servers of the release: each has a synthetic Git project with an uncommitted change, a source file, a table, a PDF, an image, a Mermaid diagram and a binary file, and a thread the stock Replay agent plays, and the first links the second. A local page gives the browser preview something to load. Each build is served from an asset server that disables caching and forwards the backend paths to the servers, as the stock development proxy does.

For each build it pairs a fresh browser profile and measures cold starts: the time to the first render, the time retention takes, the JavaScript heap, the renderer's memory and, for Kiroshi, the splash notice and the sidebar's unofficial label. It then walks every route in the release's route tree, with the fixtures' ids, and a set of lazy panels. It checks that routes render nonempty pages without the error or not-found screen, then compares each route’s path and visible headings. Specific assertions check the license list in Settings → Open source licenses, a drawn terminal font preview in Settings → Appearance, a terminal that runs a command on the server, an expanded diff that shows the change, each file preview showing its file, a browser preview whose server browser loads the page, and the dialogs and pickers with their content. It walks:

- the stock build with its assets served, as the reference, which must pass every check, and with the asset server down;
- the Kiroshi build with the asset server down after retention has finished, then importing every retained chunk, then retrying every feature that failed once assets are served again: each first in the document that stayed loaded through the outage, as a user retries, and only then, for those still broken, once more after a single reload.

Each step declares the assets fetched at use that may fail in it during the outage, each with the message its feature shows when that asset is the cause. Each step records its check, its document's time origin and document loads, Vite preload errors, the held stylesheets that answered one, the stock error and unavailable pages, every failed request and a screenshot. For each build it also opens a terminal before the outage and uses it during the outage, then opens a new terminal during the outage, and renders a failed start by failing the main chunk. A new terminal counts only when a terminal input that was not there before the click becomes active, and its shell does not have the variable the first shell set, so a command cannot land in the terminal that was already open. A new terminal's input takes focus before its shell reads, so a command that wrote nothing is typed again on a cleared line, up to three times, and the result says how many times it was typed. Finally it runs the retention runtime in Chromium against a synthetic origin, for a chunk whose earlier preload link failed or is still loading, a chunk unavailable while retention runs, and held and unheld stylesheet failures.

[`summary.mjs`](../scripts/outage-check/summary.mjs) decides the result. The Kiroshi build passes when retention completed, the stock reference opened everything, the walk covered every step, the window stayed loaded through every step in the same document, every preload error was a held stylesheet's failure its copy answered in that step, no retained chunk or stylesheet was requested, every retained chunk imported and evaluated with no request, every route shows the same path and headings as stock, every failed request for an asset fetched at use is one its step declares, every feature that failed did so because a declared asset failed and the feature showed that asset's message, every failed feature was retried in the loaded document before any reload and works again once assets return, the splash and sidebar say the build is unofficial, a failed start shows Kiroshi's name, the notice and Reload, the running terminal kept working, and a new terminal opened during the outage works in both builds, whose stock terminal must also have run a command before the outage. The features that failed because of an asset fetched at use, those that work again in the loaded window and those that needed the reload are recorded for the operator, not passed over. `<evidence>/results.json` holds every measurement, step, retry and probe, and pairs of screenshots of stock with its assets served and Kiroshi during the outage, with their pixel difference, which measures image area and not function.

### The live Desktop check

The [live check](../release-inputs/README.md#check-the-reference-live-in-an-isolated-desktop) runs a Kiroshi build in unmodified Desktop as it runs the stock reference: mount `<kiroshi dir>/source/apps/web/dist` and pass `--build <kiroshi dir>`. For a Kiroshi build it checks the build against its own report instead of the release input's stock reference, and adds a step that checks, in the custom frontend, the window title, the empty registry, completed retention, the sidebar's name and the unofficial-build notice in Settings. It passes with `passed: 14/14 steps`.

To exercise a different Desktop release, use its verified release input, download record and check image in a separate disposable container. Mount the same Kiroshi build. Pass `--input` for the build as before and add `--desktop-input <other release input>`. Pass that release’s download record and image as `--desktop-record` and `--image`. See [installer verification](../release-inputs/README.md#verify-the-matching-desktop-and-server-downloads) and [the recovery guide](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/custom-frontends.md#switch-back-or-recover).

The mismatch run opens the build through the native picker, verifies the served files and sees the two versions before and after a document reload. It checks the absence of the stock bootstrap and app entry from resource timing, and checks for the extension runtime and the stock app in the document. It clicks **Restore Bundled Frontend**, then reads the saved Desktop settings and verifies that the bundled page renders and serves the same document bytes as before the switch. `results.json` ties both runs to the build revision and records the verified installer and server, runtime versions, assertions and screenshots.

### Details widgets and right-panel tabs

The [thread contribution edits](thread-contributions.mjs) add a widget region after the stock details controls and place contributed tabs in the stock panel. The panel stores a thread's contributed tabs and their selection under `kiroshi:right-panel-tabs:v1`. Plugin tabs in another thread get fresh instances. Restoring the saved selection without its plugin shows the saved tab and a close control.

The default build has an empty registry and no synthetic fixture API. Use the [live Desktop check](../release-inputs/README.md#check-the-reference-live-in-an-isolated-desktop) with `--thread-panels empty` to compare the bundled and derived details controls, keyboard actions, resize, reload and focus. For the synthetic check, build a separate candidate with the fixture overlay:

```sh
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json \
  --change-set derivation/fixtures/thread-panels-change-set.mjs --out <fixture-build>
```

Mount the fixture build in a fresh live Desktop container and run the check with `--thread-panels synthetic`. It starts with the empty comparison, then seeds real threads through the stock connection in the local and paired projects. It checks a widget update in the same details card, disposal on navigation to a closed details card and on unload, and a working terminal and diff alongside the contribution. It also checks that returning to a server thread keeps typing in a stock editor, while explicit tab activation, reload and unload each have their expected focus and selection behavior. It also exercises asynchronous failures and Retry for both kinds of contribution, including focus preservation when the user moves to another control. The build's change set report names the two integration points and rejects missing, ambiguous or incompatible anchors. The live check records the build revision and release digests, results and screenshots in the evidence directory.

## Sidebar extension checks

The sidebar mounts registered widgets and page entries after the stock navigation. Plugin pages use the stock router and history inside the authenticated layout. The thread field controls display, group and filter the rows selected by stock project, shelf and search rules. Field grouping uses a single list of the threads the stock sidebar currently shows and preserves their stock order within each field group. In that view, **Stock list controls** keeps the original thread group, project folder and shelf controls available below the rows. Collapsing a group or folder omits its hidden threads from the field view, and expanding it or choosing **Show more** adds the rows stock would show. Search observes the stock result list for its query before the field filter runs. Reordering by drag uses the stock list view. The empty registry renders no extension controls.

Build the default production output and a separate synthetic output from the same clean Kiroshi revision. Use `--change-set derivation/fixtures/sidebar-change-set.mjs` only for the synthetic output. It includes the sidebar fixture and an enable/unload control. The setup helpers load the authenticated stock RPC client when the check seeds deterministic IDs or assigns those threads to a stock group. The default change set contains none of these modules. Both builds support the default TypeScript, boot and upstream unit checks.

Run the [Desktop image](../scripts/desktop-check/Dockerfile) from the verified v0.1.16 downloads, with a fresh container and the [Desktop start script](../scripts/desktop-check/start.sh) mounted read-only at `/start.sh`. Mount the stock, ordinary Kiroshi and synthetic `source/apps/web/dist` directories read-only at `/stock`, `/empty` and `/fixture`, respectively. Publish the image's CDP port 9223 to a free loopback port.

```sh
node scripts/desktop-check/sidebar-check.mjs \
  --container <container> --cdp http://127.0.0.1:<port> \
  --stock-build <stock output> --empty-build <ordinary output> \
  --fixture-build <synthetic output> --evidence <evidence directory>
```

The check compares controls, row order, thread shortcuts and keyboard focus with the stock reference before enabling extensions and after unloading them. It records the scopes and field values for identical thread IDs on two servers, exercises the sidebar's page history and verifies that an ordinary build starts with no fixture API. `sidebar-results.json` records the build digests, Desktop and server versions, observed behavior and screenshots. `node --test scripts/sidebar-anchors.test.mjs` verifies that a missing sidebar, page or field hook reports its extension point and upstream file.

### Combined sidebar and thread panel check

Build a separate Desktop fixture output with both definitions and the shared setup helpers:

```sh
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json \
  --change-set derivation/fixtures/combined-change-set.mjs --out <combined-fixture-build>
```

Mount that output in a fresh Desktop container and run the [live check](../release-inputs/README.md#check-the-reference-live-in-an-isolated-desktop) with `--thread-panels combined`. After the panel parity and lifecycle checks, it enables both fixtures on a real server thread, types a note, and checks that unloading the sidebar preserves the same panel input and note. It unloads the panels and checks for disposal and recovery to Diff, then repeats in reverse and checks that the sidebar widget and field observer keep their instances. Run the standalone sidebar check above for sidebar navigation, search and stock-list parity.
