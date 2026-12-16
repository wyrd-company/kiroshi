# Upgrade rehearsal

These scripts regenerate base Kiroshi for a newer upstream release with the same routine as the release it replaces. They prove that a broken integration target stops the build, and they return to the known-good build in its own Desktop. The [release routine](../../docs/technical-designs/release-routine.yml) describes the design. The [upgrade rehearsal report](../../docs/spikes/upgrade-rehearsal.yml) records the first run, from `v0.1.16` to `v0.1.17-nightly.20261215.6275`.

A rehearsal only proves the routine. It never promotes or publishes a build, and it signs nothing. The signed, cross-release transitions run against the signed service.

## Run the routine for each release

You need Docker, Git, the Node.js version in the input's `toolchain.node` first on `PATH`, any recent pnpm, a checkout with no uncommitted changes, and about 30 GB of disk for each release. `gh` lets the builds read upstream CI for the release commit.

Run the same command once for each release input, each into its own new directory:

```sh
scripts/upgrade-rehearsal/rehearse.sh --input release-inputs/v0.1.16.json --work <old dir> \
  --prefix <name> --cpus 4,5 --port 19410
scripts/upgrade-rehearsal/rehearse.sh --input release-inputs/v0.1.17-nightly.20261215.6275.json \
  --work <new dir> --prefix <name> --cpus 6,7 --port 19420
```

`--prefix` names the Docker images and containers, so a run never replaces another run's image tag. Image tags and container names also carry the release version, so the runs of both releases can share a prefix and run at the same time. `--cpus` pins the heavy commands and containers to those CPUs, and every heavy command runs with `nice -n 10`. `--workers` sets the build and test workers (default 2). `--port` is the first of five loopback ports the run uses.

The command runs these steps in order and records each one in `<dir>/steps.tsv`, with its output in `<dir>/logs/`:

| Step | Command | Stops the run when it fails |
| --- | --- | --- |
| `check-release` | `stock-reference.mjs check`: tag, tree, toolchain, lockfile and build variables | Yes, exit 3 |
| `check-change-set` | `kiroshi-build.mjs check`: every integration location and the branding review | Yes, exit 4 |
| `verify-downloads` | `stock-reference.mjs desktop`: the installer and server archive against GitHub's digests, the update manifest and `SHA256SUMS` | Yes, before anything is installed |
| `desktop-image` | The [Desktop check image](../desktop-check/Dockerfile) from the verified downloads | Yes |
| `stock-build`, `kiroshi-build`, `combined-build` | The stock reference, base Kiroshi compared with it, and the build with the synthetic sidebar and thread panel fixtures | Yes |
| `live-empty` | The [live Desktop check](../../release-inputs/README.md#check-the-reference-live-in-an-isolated-desktop) of base Kiroshi with `--thread-panels empty`: the stock comparison with no plugins | No |
| `live-combined` | The live check of the fixture build with `--thread-panels combined`: details widgets, right panel tabs and both fixtures together | No |
| `sidebar-keyboard`, `sidebar-pointer` | The [sidebar check](../../derivation/README.md#sidebar-extension-checks): sidebar widgets, pages and thread fields against stock and the empty build, opening the ungrouped remote thread after stock grouping by keyboard and by pointer | No |
| `outage` | The [on-demand asset check](../../derivation/README.md#the-on-demand-asset-check) against the stock reference | No |

Each live step starts unmodified Desktop in a new container with a fresh profile and `T3CODE_DISABLE_AUTO_UPDATE=1`. `versions-start.txt` and `versions-end.txt` record the tools, the Kiroshi revision, the release input's digest and the image labels. The command exits 0 only when every step passed.

Then run each release's base Kiroshi in the other release's Desktop. Each must stay blocked on its recovery page and restore that Desktop's bundled frontend:

```sh
scripts/upgrade-rehearsal/rehearse.sh --input release-inputs/v0.1.16.json --work <old dir> \
  --desktop-input release-inputs/v0.1.17-nightly.20261215.6275.json --desktop-work <new dir> --prefix <name> --port 19430
scripts/upgrade-rehearsal/rehearse.sh --input release-inputs/v0.1.17-nightly.20261215.6275.json --work <new dir> \
  --desktop-input release-inputs/v0.1.16.json --desktop-work <old dir> --prefix <name> --port 19431
```

Compare the two runs: each `kiroshi/report.md` lists the source difference, the output comparison with stock and the inventory of assets fetched at use, and each evidence folder holds its `results.json`.

## Adjust the change set for a new release

When `check-change-set` fails, follow [Refresh the release input](../../derivation/README.md#refresh-the-release-input). Move each failed anchor to the same place in the new code without weakening it. Where possible, choose text both releases contain once, so the earlier release keeps the same source difference. Review each new line that names T3 Code. A reviewed line that only some releases contain lists them in `releases` in [`branding-review.json`](../../derivation/branding-review.json).

## Break an integration target

[`break-target.mjs`](break-target.mjs) commits a copy of a release in which one integration target is removed or duplicated, writes a release input for that commit and runs the documented build against it:

```sh
node scripts/upgrade-rehearsal/break-target.mjs --input <release input> \
  --change right-panel-tab/chat-content --mode remove --out <new dir>
node scripts/upgrade-rehearsal/break-target.mjs --input <release input> \
  --change right-panel-tab/chat-content --mode duplicate --out <new dir>
```

It passes, with exit code 0, only when the build exits 4, its report is `rejected`, a diagnostic names the change, its extension point, its upstream file and `missing-anchor` or `ambiguous-anchor`, and the build left no `dist`, `dist.sha256` or `kiroshi.patch`. `<dir>/result.json` records the fixture commit, the command, the diagnostics and the result.

Then show that the known-good build still runs in its own Desktop. The third form of the command runs one live check of a build in an earlier run's Desktop, with a fresh profile:

```sh
scripts/upgrade-rehearsal/rehearse.sh --input release-inputs/v0.1.16.json --work <old dir> \
  --check recovery --build <old dir>/kiroshi --prefix <name> --port 19432 -- --thread-panels empty
```

Finally build from clean sources again with the newer release's own input. Use a new directory, and compare the source difference and output digests with the earlier build of that input.

## Show that the empty-registry check catches stray markup

[`fixtures/stray-details-region.mjs`](fixtures/stray-details-region.mjs) builds base Kiroshi whose thread details card renders an empty widget region. The live check of that build with `--thread-panels empty` must fail on the count of contributed regions in the open card:

```sh
node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.16.json \
  --change-set scripts/upgrade-rehearsal/fixtures/stray-details-region.mjs --checks none --out <stray dir>
scripts/upgrade-rehearsal/rehearse.sh --input release-inputs/v0.1.16.json --work <old dir> \
  --check stray-details --build <stray dir> --prefix <name> --port 19433 -- --thread-panels empty
```

## Recover

A refused or failed build changes nothing that is already running. Nothing is built or promoted. The known-good build keeps serving, and its folder stays where it is.

- **Desktop updated before Kiroshi.** Kiroshi starts only in the Desktop release it was built from. Another release opens Kiroshi's recovery page, which shows both versions. Choose **Restore Bundled Frontend** to continue in the installed Desktop's own frontend. If the page cannot restore, choose **View → Restore Bundled Frontend**. On Linux and Windows, tap **Alt** to show the menu. Connections, settings and running work stay as they were.
- **Return to the known-good release.** Install the matching Desktop after verifying its installer as [Release inputs](../../release-inputs/README.md#verify-the-matching-desktop-and-server-downloads) describes. Check **About T3 Code**, then choose **View → Use Custom Frontend…**, paste the known-good build's `source/apps/web/dist` and choose **Trust and Use**. The live check's `live-empty` step proves this path for a build folder.
- **Stored data.** A newer server migrates its database forward, and the rehearsal ran each release in its own profile. The [report](../../docs/spikes/upgrade-rehearsal.yml) lists the migrations the pair did not exercise. Do not move a profile a newer release has opened back to an older Desktop without a backup of its database.
- **Repair.** Fix the change set on a new branch, as above. Run the routine again from a new directory, and promote only when every gate passes on the same revision.
