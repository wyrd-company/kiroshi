# Release inputs

A release input pins one upstream T3 Code release as the starting point for a Kiroshi build. It names the tag and the commit the tag must resolve to, the toolchain and lockfile at that commit, the matching Desktop and server downloads, and how the web build treats every variable it reads. [`v0.1.16.json`](v0.1.16.json) is the first release whose Desktop can load a custom frontend. [`v0.1.17-nightly.20261215.6275.json`](v0.1.17-nightly.20261215.6275.json) is a published nightly that the [upgrade rehearsal](../scripts/upgrade-rehearsal/README.md) uses as the newer release. It is for rehearsals only and is never promoted or published.

`scripts/stock-reference.mjs` turns a release input into the stock reference: the upstream web app built unchanged, with a report of what went in and what came out. Kiroshi builds are compared with it.

## Build the stock reference

You need Git, the exact Node.js version in the input's `toolchain.node` first on `PATH`, and any recent pnpm on `PATH`; pnpm switches itself to the version in `toolchain.packageManager`. Allow about 10 GB of disk for the output and its package store. `gh` is optional; with it, the report includes upstream CI for the release commit.

1. Check the release before building anything:

   ```sh
   node scripts/stock-reference.mjs check --input release-inputs/v0.1.16.json
   ```

   Every line starts with `PASS` and the last line says `passed`. The check fetches the tag and rejects it, with exit code 3, when the tag resolves to another commit, the tree differs, Desktop at that commit lacks custom frontend support, the commit ships a dotenv file the build loads (`.env` or `.env.local` at the root, any `.env` file in `apps/web`), the toolchain or lockfile differs from the input, or the web build reads a variable the input does not classify or uses the environment in a way the check cannot list. Each rejection names what is missing or different. Git runs without the caller's `GIT_*` variables, so they cannot redirect the checkout.

2. Build into a new or empty directory:

   ```sh
   node scripts/stock-reference.mjs build --input release-inputs/v0.1.16.json --out <dir>
   ```

   `<dir>` is where the reference goes. Add `--store <path>` to reuse a pnpm package store between builds, `--checks boot,unit,browser` to add the upstream browser tests, and `--workers <n>` to change the default of four parallel workers.

3. Read `<dir>/report.md`. A passing build ends with `passed: stock reference v0.1.16` and exit code 0. The report records the input, the resolved commit and tree, every prerequisite, the toolchain, the build environment with every unset variable, each command with its exit code, the upstream checks, upstream CI and the output digests.

### Upstream CI

With `gh`, the build reads every upstream check run at the release commit after its own checks. A run that failed, or one still queued or running, fails the build. A failure of the build's own checks is reported first and is never excused. Without `gh`, or when CI cannot be read, the report says upstream CI is unavailable.

A prerelease input may accept a completed failed run with `upstreamCi.accepted`. Each entry gives the run's `name`, its job `url` in the upstream repository's GitHub Actions, its failed `conclusion` and the `reason` it does not affect the build, with the authority that accepted it. The build passes as `accepted` only when every failed run matches an entry by name, URL and conclusion, and every entry matches a failed run. A failed run no entry names, a run still in progress, an entry that matches no failed run and unreadable CI all fail the build. The JSON and Markdown reports keep the failed run with each entry and whether it matched, and the last line of the output and of `report.md` names the accepted failure. A stable release must pass upstream CI: a stable input with entries is invalid and stops every command with exit code 2. [`v0.1.17-nightly.20261215.6275.json`](v0.1.17-nightly.20261215.6275.json) accepts one failed run, its update-feed check, for the upgrade rehearsal.

The build installs from the frozen lockfile and builds `apps/web` in an environment that holds only `PATH`, a scratch `HOME`, `APP_VERSION` and `T3CODE_DESKTOP_UPDATE_REPOSITORY`. The runner sets `PATH`, to the checked Node.js and pnpm and the system directories, and `HOME`; a release input that tries to set either is refused. It fails when install or build changes a tracked file, when `index.html` references an asset by anything but an origin-relative URL, or when the output differs from the `reference` the input records.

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

The command downloads the Desktop installer and the server archive for `--platform` (default `linux-x64`). Both must come from the release page of the input's tag in its upstream repository. Before downloading, it checks that GitHub's record of that release names the tag and serves every file from it. It checks the installer's SHA-256 and size against GitHub's digest for that release asset, and its SHA-512 and size against its entry in the platform update manifest, such as `latest-linux.yml`, whose version must be the release version. It checks the server archive against GitHub's digest and `SHA256SUMS`. Each must also match the input. Any difference stops the command with exit code 3. Do not install the files in that case. `<downloads>/desktop.json` records each file, its byte count, the local and published digests, the manifest version and links to the release records. These digests show that the files are the ones the release published; they are not a publisher signature.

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
| `upstreamCi.accepted` | Prerelease inputs only: the failed upstream check runs the build accepts, each with `name`, `url`, `conclusion` and `reason`. See [Upstream CI](#upstream-ci) |
| `build.workspace` | The upstream workspace that is built, `apps/web` |
| `build.environment` | Every variable the web build reads, with its value, or `null` to keep it unset. `PATH` and `HOME` belong to the build runner and cannot appear here. |
