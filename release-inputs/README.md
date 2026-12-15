# Release inputs

A release input pins one upstream T3 Code release as the starting point for a Kiroshi build. It names the tag and the commit the tag must resolve to, the toolchain and lockfile at that commit, the matching Desktop and server downloads, and how the web build treats every variable it reads. [`v0.1.16.json`](v0.1.16.json) is the first release whose Desktop can load a custom frontend.

`scripts/stock-reference.mjs` turns a release input into the stock reference: the upstream web app built unchanged, with a report of what went in and what came out. Kiroshi builds are compared with it.

## Build the stock reference

You need Git, the exact Node.js version in the input's `toolchain.node` first on `PATH`, and any recent pnpm on `PATH`; pnpm switches itself to the version in `toolchain.packageManager`. Allow about 10 GB of disk for the output and its package store. `gh` is optional; with it, the report includes upstream CI for the release commit.

1. Check the release before building anything:

   ```sh
   node scripts/stock-reference.mjs check --input release-inputs/v0.1.16.json
   ```

   Every line starts with `PASS` and the last line says `passed`. The check fetches the tag and rejects it, with exit code 3, when the tag resolves to another commit, the tree differs, Desktop at that commit lacks custom frontend support, the commit ships a `.env` or `.env.local`, the toolchain or lockfile differs from the input, or the web build reads a variable the input does not classify. Each rejection names what is missing or different.

2. Build into a new or empty directory:

   ```sh
   node scripts/stock-reference.mjs build --input release-inputs/v0.1.16.json --out <dir>
   ```

   `<dir>` is where the reference goes. Add `--store <path>` to reuse a pnpm package store between builds, `--checks boot,unit,browser` to add the upstream browser tests, and `--workers <n>` to change the default of four parallel workers.

3. Read `<dir>/report.md`. A passing build ends with `passed: stock reference v0.1.16` and exit code 0. The report records the input, the resolved commit and tree, every prerequisite, the toolchain, the build environment with every unset variable, each command with its exit code, the upstream checks, upstream CI and the output digests.

The build installs from the frozen lockfile and builds `apps/web` in an environment that holds only `PATH`, a scratch `HOME`, `APP_VERSION` and `T3CODE_DESKTOP_UPDATE_REPOSITORY`. It fails when install or build changes a tracked file, when `index.html` references an asset by anything but an origin-relative URL, or when the output differs from the `reference` the input records.

The output is in `<dir>`:

| Path | Holds |
| --- | --- |
| `source/` | The clean checkout of the release commit, with its dependencies. Compare derived builds with it. |
| `source/apps/web/dist/` | The built reference, the folder Desktop loads |
| `dist.sha256` | The digest of every output file; run `sha256sum -c <dir>/dist.sha256` inside the build folder to check it |
| `report.md`, `report.json` | The report, for people and for tools |
| `logs/` | The output of each command |

Two builds of the same input produce the same files. Only `.vite/manifest.json` lists its worker entries in a different order each time, so the report also gives a canonical digest that reads that file with sorted keys. The input's `reference` records the canonical digest and file count of a passing build.

## Open the reference in Desktop

1. In **About T3 Code**, check that Desktop's version is the input's `version`. A reference from another release can expect bridge methods or server features that Desktop does not have.
2. Choose **View → Use Custom Frontend…**. On Linux and Windows, tap **Alt** to show the menu.
3. Paste the full path to `<dir>/source/apps/web/dist` and choose **Trust and Use**. The window reloads with the reference. Your connections, settings and running work stay as they were.
4. To return to the stock frontend, choose **View → Restore Bundled Frontend**.

## Verify the matching Desktop and server downloads

Before installing Desktop or the server for a check, download them and verify them against the release's own records:

```sh
node scripts/stock-reference.mjs desktop --input release-inputs/v0.1.16.json --out <downloads>
```

The command downloads the Desktop installer and the server archive for `--platform` (default `linux-x64`). It checks the installer's SHA-256 and size against GitHub's digest for that release asset, and its SHA-512 and size against its entry in the platform update manifest, such as `latest-linux.yml`, whose version must be the release version. It checks the server archive against GitHub's digest and `SHA256SUMS`. Each must also match the input. Any difference stops the command with exit code 3. Do not install the files in that case. `<downloads>/desktop.json` records each file, its byte count, the local and published digests, the manifest version and links to the release records. These digests show that the files are the ones the release published; they are not a publisher signature.

## Check the reference live in an isolated Desktop

`scripts/desktop-check` runs unmodified Desktop and a second server of the same release in a container with a virtual display and a fresh profile. You need Docker and a stock reference build.

1. Verify the downloads as in the previous section, then build the image from them:

   ```sh
   docker build -f scripts/desktop-check/Dockerfile \
     --build-arg DESKTOP_ASSET=T3-Code-x86_64.AppImage \
     --build-arg SERVER_ASSET=t3-0.1.16-linux-x64.tar.gz \
     -t kiroshi-desktop-check:0.1.16 <downloads>
   ```

2. Start Desktop with the reference mounted read-only and an evidence folder the container can write:

   ```sh
   mkdir -p <evidence> && chmod a+rwx <evidence>
   docker run -d --name kiroshi-desktop-check --shm-size=1g -p 127.0.0.1:19223:9223 \
     -v <dir>/source/apps/web/dist:/reference/dist:ro \
     -v "$PWD/scripts/desktop-check:/harness:ro" -v <evidence>:/evidence \
     kiroshi-desktop-check:0.1.16 /harness/start.sh
   ```

3. Wait about 20 seconds for Desktop and the second server to start, then run the check:

   ```sh
   node scripts/desktop-check/live-check.mjs \
     --playwright <dir>/source/apps/web/node_modules/playwright \
     --container kiroshi-desktop-check --cdp http://127.0.0.1:19223 \
     --evidence <evidence> --reference-index <dir>/source/apps/web/dist/index.html
   ```

   In the bundled frontend, the check adds a synthetic project, saves an appearance and two general settings, pairs the second server and runs a command in a terminal. It then switches to the reference through **View → Use Custom Frontend…** and confirms that Desktop reports a custom frontend, that the reference's entry script is loaded, that the settings, both environments and their projects, and the same terminal session carry over, and that **Ctrl+R** keeps a settings route and a thread route. Finally it restores the bundled frontend from the View menu. It prints `passed: 12/12 steps` and exits 0 when every step passes. `<evidence>/results.json` records each step's observations next to its screenshots.

4. Remove the container when you are done:

   ```sh
   docker rm -f kiroshi-desktop-check
   ```

The check adds only `--remote-debugging-port` to Desktop's command line, to read and drive the window. Desktop's own launcher adds `--no-sandbox` where the container lacks user namespaces. The profile's default keyring is a plain keyring with no password, so Desktop can save the paired connection without a prompt.

## Fields

| Field | Meaning |
| --- | --- |
| `upstream` | The Git repository the tag is fetched from |
| `tag`, `commit`, `tree` | The release tag, the commit it must resolve to and that commit's tree |
| `version` | The release version; Desktop, the server and `APP_VERSION` must all report it |
| `toolchain` | The `engines.node` and `packageManager` values at the release commit |
| `lockfile` | `pnpm-lock.yaml` and its SHA-256 at the release commit |
| `desktop`, `server` | The release page and, per platform, the download's name, byte count and digests, with the update manifest or checksum file that lists it |
| `reference` | The file count and canonical digest of a passing build of this input |
| `build.workspace` | The upstream workspace that is built, `apps/web` |
| `build.environment` | Every variable the web build reads, with its value, or `null` to keep it unset |
