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
   node scripts/kiroshi-build.mjs check --input release-inputs/v0.1.18.json
   ```

   It runs the stock reference's release checks, then checks each change's location against the release and prints one `PASS` or `FAIL` line per change. It ends with the source difference's tree and patch digest, and `passed`. `task check` runs this check.

2. Build into a new or empty directory. Pass the stock reference of the same input to compare the outputs file by file:

   ```sh
   node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.18.json --out <dir> --stock <stock dir>
   ```

   The default checks are `typecheck,boot,unit`: a type check of the changed web app with the release's own TypeScript, which covers Kiroshi's files and edits, and the stock reference's boot and unit checks. Add `browser` for the upstream browser tests. `--store <path>` reuses a pnpm package store and `--workers <n>` changes the default of four parallel workers.

3. Read `<dir>/report.md`. A passing build ends with `passed: Kiroshi v0.1.18` and exit code 0.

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
- no source map (`*.map`) files are emitted in the build output;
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

### Settings → Plugins

[`settings-changes.mjs`](settings-changes.mjs) attaches `/settings/plugins`, and `/settings/plugins/<pluginId>` for each plugin's page, to the stock Settings layout. It places the entry after the stock ones, names a plugin's page in the breadcrumb after the way back to the list, and counts both with the pages that no machine or project scope applies to. It also connects the Plugins pages to the stock Settings search, so searching for Plugins, Kiroshi or an installed plugin’s title finds the page. It edits no generated route file and none of the stock section lists. The entry and its search results appear only when `/kiroshi-config.json` names a Kiroshi service.

| File | Holds |
| --- | --- |
| [`web/kiroshi/settings-page.tsx`](web/kiroshi/settings-page.tsx) | The entry, the breadcrumb, the list of plugins and the account |
| [`web/kiroshi/settings-search.ts`](web/kiroshi/settings-search.ts) | The Plugins list and installed plugin titles in Settings search |
| [`web/kiroshi/plugin-page.tsx`](web/kiroshi/plugin-page.tsx) | A plugin's page: its switch, what it waits for, its settings, what it can do and where it runs |
| [`web/kiroshi/required-setup.tsx`](web/kiroshi/required-setup.tsx) | The form for a required plugin and the question that opens it from outside Settings |
| [`web/kiroshi/setup-first.tsx`](web/kiroshi/setup-first.tsx) | What comes before everything else: the screen with the sign-in and the setup, and the cover of each thread in its own window |
| [`web/kiroshi/plugin-updates.tsx`](web/kiroshi/plugin-updates.tsx) | The update notices in Settings and the sidebar, and the link to review an update in the Controller |
| [`web/kiroshi/cover.ts`](web/kiroshi/cover.ts) | Opens a screen over a window and keeps the app's keyboard shortcuts away meanwhile. [`desktop-start.ts`](web/kiroshi/desktop-start.ts) loads it before the app, because it has to hear each key first |
| [`web/kiroshi/asked-setups.ts`](web/kiroshi/asked-setups.ts) | What this computer has asked each person to set up, in `localStorage`, so that it asks once |
| [`web/kiroshi/settings-parts.tsx`](web/kiroshi/settings-parts.tsx) | What the list and a plugin's page share |
| [`web/kiroshi/contribution-failures.ts`](web/kiroshi/contribution-failures.ts) | The widgets and thread fields that failed, for the plugin's page |
| [`web/kiroshi/plugin-status.ts`](web/kiroshi/plugin-status.ts) | The state of each plugin and of each place it runs, in words, without React |
| [`web/kiroshi/settings-fields.tsx`](web/kiroshi/settings-fields.tsx) | The control for each setting type a schema can declare |
| [`web/kiroshi/plugin-settings.ts`](web/kiroshi/plugin-settings.ts) | Loading, the queue of configuration writes, drafts, grants and the `settings-section` host calls, without React |
| [`web/kiroshi/personal-layers.ts`](web/kiroshi/personal-layers.ts) | Where an edit lands in a user's ordered personal layers |

`scripts/plugin-status.test.mjs` covers every state, and `scripts/plugin-settings.test.mjs` the last two files. [`web/kiroshi/settings-page.browser.test.tsx`](web/kiroshi/settings-page.browser.test.tsx) walks the list and the pages against a made-up Controller, and [`web/kiroshi/required-setup.browser.test.tsx`](web/kiroshi/required-setup.browser.test.tsx) sets up a required plugin as a new person does. [`web/kiroshi/setup-first.browser.test.tsx`](web/kiroshi/setup-first.browser.test.tsx) covers a window in the middle of work and takes every way out. All three run with upstream's `browser` suite. The states have the words that the Controller's page gives them in [`words.js`](../packages/service/src/extensions/ui/words.js), so change both together. The [plugin settings design](../docs/technical-designs/plugin-settings.yml) gives the rules.

When the look of the list or of a plugin's page changes, capture the documentation media again, `settings-plugins.png`, `settings-plugins.gif` and `settings-plugin.png` in `docs/user/assets/`, from a finished build:

```sh
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.18.json --out <out>
npm pack @wyrd-company/kiroshi-plugin-git-identity@^0.3.0 --pack-destination <out> && tar -xzf <out>/wyrd-company-kiroshi-plugin-git-identity-*.tgz -C <out>
node scripts/capture-docs/capture.mjs --build <out> --git-identity <out>/package
```

[`capture.mjs`](../scripts/capture-docs/capture.mjs) needs Docker and ffmpeg. It runs unmodified Desktop in a container against a synthetic service with five plugins, among them the example package of [Add settings to a plugin](../docs/user/plugin-settings.md). It finds the plugin that needs a permission in the list, allows it, and shows the page of the real Git Identity, which the guide uses as its example, with a person's details. The picture needs the settings that Git Identity has since 0.3.0. To show a version that npm does not have, run `npm pack` with the path of `packages/git-identity` in a checkout of [kiroshi-plugins](https://github.com/wyrd-company/kiroshi-plugins) instead. Beside another T3 Code server, run it in a container and pass `--network container:<id>`, because Desktop starts a server of its own.

When the question, the line or the form changes, capture `required-plugin.gif` and `required-plugin.png` again with [`required-setup.mjs`](../scripts/capture-docs/required-setup.mjs), which takes the same options except `--git-identity`. It adds a required plugin while a person writes a message in Desktop, sets the plugin up, and checks that the window stays as it was:

```sh
node scripts/capture-docs/required-setup.mjs --build <out>
```

When the screen that comes before everything else changes, do the same with [`setup-first.mjs`](../scripts/capture-docs/setup-first.mjs), which writes `setup-first.gif` and `setup-first.png`. When a new release changes how T3 Code listens for keys, hosts its dialogs or draws threads in their own windows, cover a running turn in that Desktop, press a few shortcuts and take the cover away: the anchors of `KiroshiSetup`, `KiroshiPopoutCover` and `isCovered` do not notice such a change.

### Signing in to Kiroshi

[`sign-in-changes.mjs`](sign-in-changes.mjs) places what a person meets outside Settings, and the [sign-in design](../docs/technical-designs/sign-in.yml) says how the exchange works. An edit in the stock `DesktopWebLinkCoordinator.tsx` reads the text of a `t3code://pair` link before the stock pairing code. A text that starts with `kiroshi-signin:` finishes the sign-in, and every other link pairs a server as in stock. The question whose account it is stands beside the stock confirmation in `__root.tsx`, so it covers whatever the window shows, and what asks for the setup of a required plugin, the question or the screen, stands beside it. The line to sign in, or to set up a required plugin, is the first child of the sidebar's footer.

| File | Holds |
| --- | --- |
| [`web/kiroshi/sign-in.tsx`](web/kiroshi/sign-in.tsx) | The card in Settings, the sidebar line, the question about the account and the link's receiver |
| [`web/kiroshi/activation.ts`](web/kiroshi/activation.ts) | The exchange with the Controller, and what the window keeps in `localStorage` for each Controller origin: the session, the last account and the pending sign-in |

`packages/service/test/desktop-signin.test.mjs` runs the runtime against a real Controller and a synthetic provider. [`web/kiroshi/sign-in-link.browser.test.tsx`](web/kiroshi/sign-in-link.browser.test.tsx) opens links in the derived coordinator, and runs with upstream's `browser` suite. When a new release changes how Desktop passes a pairing link on, finish one sign-in in that Desktop.

### Connecting this window's servers

[`web/kiroshi/servers.tsx`](web/kiroshi/servers.tsx) tells Kiroshi's runtime which T3 Code servers this window has, and makes the pairing link for one that a plugin of the signed-in person waits for. It stands beside the question about the account in `__root.tsx`, draws nothing, and is the only file that uses the person's own access to a server: it calls the stock `createPairingCredential` command once for each link. [`web/kiroshi/activation.ts`](web/kiroshi/activation.ts) asks the Controller which servers wait, decides when to try, and sends the link. The [service roles](../docs/technical-designs/service-roles.yml) `connecting-servers` section gives the rules.

`packages/service/test/connect-servers.test.mjs` runs the runtime against a real Controller and Agents. [`web/kiroshi/servers.browser.test.tsx`](web/kiroshi/servers.browser.test.tsx) checks what is asked of T3 Code, and runs with upstream's `browser` suite. When a new release changes pairing links or their permissions, connect one server in that Desktop. [`connect-server.mjs`](../scripts/capture-docs/connect-server.mjs) does that, checks that the window stays as it was, and records the result. It takes the same options as `capture.mjs` above, except `--git-identity`:

```sh
node scripts/capture-docs/connect-server.mjs --build <out>
```

### Identity and notices

Kiroshi distributes an unofficial build, so the [T3 Code trademark policy](https://github.com/pingdotgg/t3code/blob/v0.1.16/TRADEMARK.md) asks it to use its own branding, to say prominently that it is unofficial and to keep references to T3 Code factual. The change set:

- names the app Kiroshi in the window title, the splash screen, the sidebar's home link, standalone pages such as pairing, error and not-found pages, and the web app manifest, keeping the release channel the stock name shows;
- draws Kiroshi's mark wherever the stock app draws the T3 wordmark, with the pink slash on the splash screen and beside the name, and in one colour among other icons;
- shows a neutral glyph in place of the T3 Code app icon, replaces the favicons and install icons, and gives notifications Kiroshi's icon;
- adds `NOTICE.txt` to the build with the unofficial-build statement, where the build came from, how Kiroshi refers to T3 Code, and T3 Code's MIT License as the release ships it, which the license asks every copy to carry;
- shows the unofficial-build statement as the first row of Settings → About → Legal.

The default theme is named Kiroshi in Appearance; its `default` identifier and stock light and dark colors remain unchanged. The inherited T3 Chat preset is named Rose; its `t3-chat` identifier and stock light and dark colors remain unchanged, so saved selections continue to work. Checks catch a return to either stock label.

Where the stock app speaks as itself, Kiroshi uses its own name: the startup error page, the first-run welcome, the star prompt, the read-aloud preview, the notice about hidden characters removed from a linked prompt, and the client name a browser session reports to the server. The star prompt and the startup error page's bug report link still lead to T3 Code's repository, and say so.

Text that names T3 Code Desktop, T3 Code servers and T3 Connect stays as it is, because Kiroshi runs in unmodified T3 Code Desktop against T3 Code servers and those sentences describe them. [`branding-review.json`](branding-review.json) lists every line of the changed source that still names T3 Code, with the reason it stays: the Desktop app, a server, a T3 Code service, the author of server messages, the project, hosted pages Kiroshi never shows, and other factual references. `check` and `build` fail on a line the list does not hold and on a listed line that is gone, so a new release cannot add product copy unreviewed. A reviewed line that only some releases contain lists their tags in `releases`; a line without `releases` applies to every release. Translation catalogs are not scanned: they translate these lines, and a line Kiroshi changes has no translation, so it shows in English. Upstream's own third-party notices stay in `third-party-licenses.json`.

To change the mark, edit `KIROSHI_MARK`, and `KIROSHI_MARK_SMALL` for 48 pixels and less, in [`brand.ts`](web/kiroshi/brand.ts), run `node scripts/identity.mjs` and commit the regenerated files in [`identity/`](identity/). `scripts/identity.test.mjs` fails while they differ from the mark, and names each file that still draws the old one: the Controller's page, the logo of the Dev Container Feature and the SVGs of the [documentation site](../docs/user/assets/brand/). Its `generate-assets.sh` renders that folder's PNGs.

## Work on the changes

`apply` writes the change set into a clean checkout of the release commit, for running the app or its tests while you work:

```sh
git clone --branch v0.1.18 --depth 1 https://github.com/pingdotgg/t3code.git <checkout>
node scripts/kiroshi-build.mjs apply --input release-inputs/v0.1.18.json --checkout <checkout>
```

It refuses a checkout at another commit or with any change, and writes nothing when a location fails. If a write fails after planning passed, for example on a read-only file, it undoes every earlier write, carrying on past any step it cannot undo, then reports the write error, says whether the checkout is as it was or lists what could not be undone, and exits with 1. Start again from a clean checkout after changing the change set. `apply` leaves the retention list empty; `build` fills it in after the build.

To add or change a change:

1. Edit [`change-set.mjs`](change-set.mjs). Give the change an `id`, a `purpose` and a `reason`. Choose the smallest anchor that is distinctive in its file; the check fails when it is missing or occurs more than once, so a move upstream stops the build instead of editing the wrong place. Insert before or after an anchor rather than replacing stock code where you can.
2. Run `node scripts/kiroshi-build.mjs check --input release-inputs/v0.1.18.json`, then `node --test scripts/`.
3. Build with `--stock` and read the source difference and the output comparison in the report.
4. Run the full derivation build with upstream checks (`--checks boot,unit,browser`, or `--checks typecheck,boot,unit,browser`) per [AGENTS.md](../AGENTS.md#three-tier-compatibility-check-triggers), plus focused unit tests in `scripts/` and `packages/`.

## Refresh the release input

When upstream publishes a release:

1. Write its release input as [Release inputs](../release-inputs/README.md) describes, and build and verify its stock reference and downloads with `scripts/stock-reference.mjs`.
2. Run `kiroshi-build.mjs check` with the new input. For each failed change, read the upstream difference at its file. Move the anchor to the same place in the new code, or, for `changed-file`, review the upstream change, update the replacement and record the new SHA-256. Never weaken an anchor to make it match. Where both releases contain the same distinctive text once, anchor there, so the earlier release keeps its source difference. Review each new or removed line the branding check reports.
3. Build with `--stock` and review the report: the source difference, the output comparison and the inventory of assets fetched at use, which lists new workers, WebAssembly or models.
4. Run the upstream web checks (`--checks typecheck,boot,unit,browser`), verify broken-target refusal as described in the [upgrade rehearsal guide](../scripts/upgrade-rehearsal/README.md), and run one thin live Electron Desktop smoke check confirming unmodified matching Desktop loads the signed bundle and renders an extension point (required at a Desktop version bump and at final epic acceptance, per [AGENTS.md](../AGENTS.md#three-tier-compatibility-check-triggers)).

## Check a build

The upstream bundled-dev test builds the derived document with the release entry, stock bootstrap and a synthetic React component in a miniature checkout. Its Node runner supplies a browser location and Vite's stylesheet hooks. The bundle itself initializes React refresh before its shared UI chunk runs, and the test verifies the component renders and the refresh registration hook exists.

During `kiroshi-build.mjs build`, `scripts/version-check/built-check.mjs` runs headless Chromium against the built `dist/` with synthetic `window.desktopBridge` responses to verify matching, mismatched, and unreadable Desktop versions and recovery behavior, followed by upstream `apps/web`'s `typecheck`, `boot`, `unit`, and optional `browser` Playwright suites. Focused unit tests in `scripts/` verify change-set planning, branding, identity, retention, sidebar anchors, extension registry updates, and thread panel storage and focus (`node --test scripts/`).

### Details widgets and right-panel tabs

The [thread contribution edits](thread-contributions.mjs) add a widget region after the stock details controls and place contributed tabs in the stock panel. The panel stores a thread's contributed tabs and their selection under `kiroshi:right-panel-tabs:v1`. Plugin tabs in another thread get fresh instances. Restoring the saved selection without its plugin shows the saved tab and a close control.

The default build has an empty registry and no synthetic fixture API. `node --test scripts/thread-panel-focus.test.mjs scripts/thread-panel-storage.test.mjs scripts/frontend-registry.test.mjs` verifies panel focus, persistence, and registry behavior. For a synthetic extension build (for example, during a thin Desktop version-bump or final epic acceptance smoke check), build with `--change-set derivation/fixtures/thread-panels-change-set.mjs` or `--change-set derivation/fixtures/combined-change-set.mjs`.

The [widget picture check](../packages/frontend-extensions/AUTHORING.md#check-your-widget-beside-t3-codes-rows) also runs in a plugin repository. For Kiroshi's examples, run `VITE_KIROSHI_PICTURES=1 pnpm exec vp test run src/kiroshi/host/details-pictures.browser.test.tsx` in the applied checkout's `apps/web` directory. The guide shows the top of the closed and open cards. From `src/kiroshi/host/pictures`, use `magick \( closed-light.png -crop 300x136+20+15 +repage \) \( open-light.png -crop 300x157+20+15 +repage \) -background white +append -strip details-widget.png` to refresh the comparison in `docs/user/assets`.

### Composer buttons

One of the [composer edits](composer-changes.mjs) places [`ComposerButtons.tsx`](web/kiroshi/ComposerButtons.tsx) after the stock attach button. It draws the `composer-button` contributions, the Kiroshi menu for those that do not fit, and their popup. It reads the width the stock controls need with the stock `measureRestingComposerControls`, so review that function and `useRestingComposerControlsLayout.ts` when a new release changes them. [`composer-buttons.ts`](web/kiroshi/composer-buttons.ts) decides how many buttons show, and `node --test scripts/composer-buttons.test.mjs` verifies that the answer leaves the stock controls their room and cannot oscillate. Three edits to the stock `composerEventScope.ts` keep drops on a plugin's popup in a popped-out window away from the message. With no such contribution the composer renders no Kiroshi element.

### Conversation and citation controls

The [conversation edits](conversation-changes.mjs) supply the active chat to [the views](web/kiroshi/ConversationPlaces.tsx) under messages, beside the panel toggles and around the message box. Check both locations of assistant actions when updating the timeline. The context strip can be absent, so the host also has a strip for contributions alone. [Cite buttons](web/kiroshi/CiteButtons.tsx) use the stock comment editor's textarea and draft callback. [Thread and group menus](web/kiroshi/ConversationMenus.tsx) use the respective stock menus in the sidebar. Keep thread menu labels aligned with the stock text-only entries on the web and Desktop. Group menus show icons. Only actions at the end of a menu path can be checked.

To check the placements, run `VITE_KIROSHI_PICTURES=1 pnpm exec vp test run --maxWorkers=1 src/kiroshi/host/conversation.browser.test.tsx` in the applied checkout's `apps/web`. The fixture turns on thread groups and the context strip, and enables the microphone for comparison in the citation editor. The pictures in `src/kiroshi/host/pictures` include each place with and without the plugin. Crop the comment editor from `light-1120-with-cite.png` for `docs/user/assets/citation-comment.png`.

### Checking a message

[`message-check-changes.mjs`](message-check-changes.mjs) asks plugins about a message in the stock send, and the [runtime design](../docs/technical-designs/frontend-extension-runtime.yml) gives the rules in its `message-checks` section. The check stands in `useComposerSend.ts` after everything that can refuse the message and before `declinePendingApprovals` and the dispatch, so look at that order when a new release changes the file. Then go through the table in its `ways-out-of-the-composer` section: a release that adds a way to send, or changes what decides the turn or the thread, needs a row and a test there. The other edits carry the ID and the model of a choice into a side chat and a send to several models, hold the composer as the stock app does while images are being prepared, and leave the stock limit notice out while a plugin stands in for it. Without a registered check, none of them waits or draws.

| File | Holds |
| --- | --- |
| [`web/message-check/send.ts`](web/message-check/send.ts) | The questions of a send, the watch over the draft, and what sends a kept message as it was pressed |
| [`web/message-check/delivery.ts`](web/message-check/delivery.ts) | Which turn a message goes to, and how one that waited is sent |
| [`web/message-check/activation.ts`](web/message-check/activation.ts) | What counts as the person's choice in a view that a plugin draws |
| [`web/message-check/state.ts`](web/message-check/state.ts) | What each composer knows of its messages, outside the composer so that it survives a visit to another thread |
| [`web/message-check/MessageChecks.tsx`](web/message-check/MessageChecks.tsx) | The line while a message is checked, the choices, and the row that stands in for choices that are not drawn |
| [`web/message-check/example.fixture.ts`](web/message-check/example.fixture.ts) | The example plugin, a daily allowance for each coding agent |

[`web/message-check/message-check.browser.test.tsx`](web/message-check/message-check.browser.test.tsx) walks all of it in the whole app, and runs with upstream's `browser` suite. When the look changes, take the pictures again, as for the [sidebar](#sidebar-extensions), with `src/kiroshi/message-check/pictures.browser.test.tsx`. `kept-light.png` is `message-check.png` in `docs/user/assets/`.

### Composer text and app actions

The [composer edits](composer-changes.mjs) add `refuses` and `insertTextAtCursor` to the handle the stock composer shares with the views beside it. `refuses` answers for another thread, and while Settings, a maximized panel, or a dialog or sheet covers the composer. `insertTextAtCursor` takes no text during dictation and for questions without a typed answer, as stock insertions do. [`composer.ts`](web/kiroshi/composer.ts) answers the `insertComposerText` and `readComposerText` host calls through that handle. [`app-actions.ts`](web/kiroshi/app-actions.ts) checks what plugins pass to `openFile`, `notify` and `startThread`. `useContributionHostBridge` connects these and `openPanelTab` to the stock right panel, notifications and new-thread handler, and gives them to every view contribution. `node --test scripts/composer-insert.test.mjs scripts/app-actions.test.mjs` verifies the refusals, spacing and argument rules.

### Sidebar extensions

[`sidebar-changes.mjs`](sidebar-changes.mjs) places what plugins add to the sidebar in the stock controls, and the [runtime design](../docs/technical-designs/frontend-extension-runtime.yml) gives the rules in its `page-icons` and `thread-fields` sections. Plugin pages use the stock router and history inside the authenticated layout. With an empty registry, the sidebar is the stock one.

| File | Holds |
| --- | --- |
| [`web/sidebar/views.tsx`](web/sidebar/views.tsx) | The page a plugin's icon opens |
| [`web/sidebar/PageIcons.tsx`](web/sidebar/PageIcons.tsx) | The icons in the footer's row, and the menu for those that do not fit |
| [`web/sidebar/fields.tsx`](web/sidebar/fields.tsx) | The fields that run, what the user chose, and the filter and groups that follow from it |
| [`web/sidebar/FieldMenu.tsx`](web/sidebar/FieldMenu.tsx) | The sections in the filter menu and the chips below the search. They copy the look of the stock `SidebarEnvironmentFilter.tsx` and of the chip for chosen projects, so compare them when a new release changes either |
| [`web/sidebar/example.fixture.ts`](web/sidebar/example.fixture.ts) | The example plugin, with a page and two fields |
| [`web/sidebar/app.fixture.ts`](web/sidebar/app.fixture.ts), [`web/sidebar/team.fixture.ts`](web/sidebar/team.fixture.ts) | The whole app with a made-up team's threads, for the browser tests |

The filter applies in the stock `useSidebarThreads`, right after the stock partition by project, so shelves, counts and search follow it. [`web/sidebar/sidebar.browser.test.tsx`](web/sidebar/sidebar.browser.test.tsx) walks all of it in the whole app, and runs with upstream's `browser` suite. When the look changes, take the pictures again, `sidebar-plugins.png` in `docs/user/assets/` among them, from an applied checkout with its dependencies installed:

```sh
cd <checkout>/apps/web
VITE_KIROSHI_PICTURES=1 pnpm exec vp test run src/kiroshi/sidebar/pictures.browser.test.tsx
```

They are in `src/kiroshi/sidebar/pictures/` of that checkout.

The default change set contains no synthetic fixture modules. Use `--change-set derivation/fixtures/sidebar-change-set.mjs` (or `derivation/fixtures/combined-change-set.mjs`) only when building a synthetic fixture output, which has the example plugin and a retired widget that must stay absent. `node --test scripts/sidebar-anchors.test.mjs` verifies that a missing page or field hook reports its extension point and upstream file.
