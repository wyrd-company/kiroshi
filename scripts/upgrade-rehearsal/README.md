# Upgrade rehearsal

These checks regenerate base Kiroshi for a newer upstream release with the same derivation commands as the release it replaces and prove that a broken integration target stops the build before producing output. The [release routine](../../docs/technical-designs/release-routine.yml) describes the design, and the [upgrade rehearsal report](../../docs/spikes/upgrade-rehearsal.yml) records the initial run from `v0.1.16` to `v0.1.17-nightly.20261215.6275`.

A rehearsal proves the derivation routine only. It never promotes or publishes a build, and it signs nothing.

## Run the routine for a release

You need Git, the Node.js version in the input's `toolchain.node` first on `PATH`, any recent pnpm, and about 10 GB of disk per release. `gh` lets the builds read upstream CI for the release commit.

```sh
node scripts/stock-reference.mjs check --input release-inputs/<release>.json
node scripts/kiroshi-build.mjs check --input release-inputs/<release>.json
node scripts/stock-reference.mjs build --input release-inputs/<release>.json --out <work>/stock --store <work>/pnpm-store
node scripts/kiroshi-build.mjs build --input release-inputs/<release>.json --out <work>/kiroshi --stock <work>/stock --store <work>/pnpm-store --checks typecheck,boot,unit,browser
```

`kiroshi-build.mjs build` runs the built Desktop release-version gate (`scripts/version-check/built-check.mjs`), type-checking, and upstream `apps/web`'s `boot`, `unit`, and `browser` suites on the derived source. Compare `<work>/kiroshi/report.md` with the previous release's report for source differences, output comparisons against stock, and the inventory of assets fetched at use.

## Adjust the change set for a new release

When `kiroshi-build.mjs check` fails, follow [Refresh the release input](../../derivation/README.md#refresh-the-release-input). Move each failed anchor to the same place in the new code without weakening it. Where possible, choose text both releases contain once, so the earlier release keeps the same source difference. Review each new line that names T3 Code. A reviewed line that only some releases contain lists them in `releases` in [`branding-review.json`](../../derivation/branding-review.json).

## Break an integration target

[`break-target.mjs`](break-target.mjs) commits a copy of a release in which one integration target is removed or duplicated, writes a release input for that commit and runs the documented build against it:

```sh
node scripts/upgrade-rehearsal/break-target.mjs --input <release input> \
  --change right-panel-tab/chat-content --mode remove --out <new dir>
node scripts/upgrade-rehearsal/break-target.mjs --input <release input> \
  --change right-panel-tab/chat-content --mode duplicate --out <new dir>
```

It passes, with exit code 0, only when the build exits 4, its report is `rejected`, a diagnostic names the change, its extension point, its upstream file and `missing-anchor` or `ambiguous-anchor`, and the build left no `dist`, `dist.sha256` or `kiroshi.patch`. `<dir>/result.json` records the fixture commit, the command, the diagnostics and the result. `node --test scripts/upgrade-rehearsal/break-target.test.mjs` runs offline unit tests for the refusal criteria.

## Recover

A refused or failed build changes nothing that is already running. Nothing is built or promoted. The known-good build keeps serving, and its folder stays where it is.

- **Desktop updated before Kiroshi.** Kiroshi starts only in the Desktop release it was built from. Another release opens Kiroshi's recovery page, which shows both versions. Choose **Restore Bundled Frontend** to continue in the installed Desktop's own frontend. If the page cannot restore, choose **View → Restore Bundled Frontend**. On Linux and Windows, tap **Alt** to show the menu. Connections, settings and running work stay as they were.
- **Return to the known-good release.** Install the matching Desktop after verifying its installer as [Release inputs](../../release-inputs/README.md#verify-the-matching-desktop-and-server-downloads) describes. Check **About T3 Code**, then choose **View → Use Custom Frontend…**, paste the known-good build's `source/apps/web/dist` and choose **Trust and Use**.
- **Stored data.** A newer server migrates its database forward. Do not move a profile a newer release has opened back to an older Desktop without a backup of its database.
- **Repair.** Fix the change set on a new branch, as above. Run the routine again from a new directory, and promote only when every gate passes on the same revision.

## Take a team from 0.6.1 to this checkout

[`from-0-6-1.mjs`](from-0-6-1.mjs) runs the published Kiroshi 0.6.0 and 0.6.1 and the released Git Identity, Quick Prompts and Broam plugins against synthetic T3 Code servers and a synthetic identity provider. It gives a team of four people and fifteen servers data on 0.6.1, starts this checkout's Controller on that data with the old Agents still running, updates servers one by one, and returns to 0.6.1 from a backup. At each stage it compares what people and owners read through the API with what 0.6.1 answered.

Download the packages once, about 160 MB. Then run it, in about 20 seconds:

```sh
packages=$(mktemp -d)
for version in 0.6.0 0.6.1; do npm install --ignore-scripts --omit=dev --prefix "$packages/kiroshi-$version" "@wyrd-company/kiroshi@$version"; done
npm install --ignore-scripts --prefix "$packages/plugins" @wyrd-company/kiroshi-plugin-git-identity@0.3.0 @wyrd-company/kiroshi-plugin-quick-prompts@0.1.0 @wyrd-company/kiroshi-plugin-broam@0.1.1
pnpm --dir packages/service install --frozen-lockfile
KIROSHI_REHEARSAL_PACKAGES=$packages node --test scripts/upgrade-rehearsal/from-0-6-1.mjs
```

It needs no network after the download, writes only below the system's temporary directory and reads no Kiroshi configuration of the machine. It does not run in CI, because of the download. [`stored-by-0-6.test.mjs`](../../packages/service/test/stored-by-0-6.test.mjs) keeps the fault it found from coming back.

It does not open the built frontend. The people's window is represented by the module that activates plugins and reads what somebody hid.
