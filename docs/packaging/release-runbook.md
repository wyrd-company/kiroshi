# Kiroshi release runbook

Every Kiroshi release is versioned by [Intentional](.intentional/config.yml) and built, smoke-tested, approved, and published by the [Intentional Release](.toha.json) `release-chain` workflows (`version.yml`, `release.yml`, `build.yml`, `smoke.yml`, and `publish-*.yml`). A release carries one or more release units, and publishes only what belongs to them. In a Kiroshi release, one accepted git revision, one pinned upstream release input (`release-inputs/*.json`), and one verified base Kiroshi frontend build publish together under the same semantic version as the GitHub Release, npm package, and container image. The Dev Container Feature and the user documentation have their own versions.

| Delivery format | Release unit | Target path | Latest tag role |
| --- | --- | --- | --- |
| Public GitHub Release | `kiroshi` | `wyrd-company/kiroshi` (`<version>`) | Release provenance manifest, `LICENSE`, `SHA256SUMS`, and changelog notes |
| npm package | `kiroshi` | `@wyrd-company/kiroshi` | npm `latest` dist-tag (published via npm Trusted Publishing OIDC) |
| GHCR container image | `kiroshi` | `ghcr.io/wyrd-company/kiroshi` | Exact `<version>`, floating `<major>.<minor>`, `<major>` (from `1.0.0`), and `latest` |
| Dev Container Feature | `kiroshi-feature` | `ghcr.io/wyrd-company/kiroshi-features/kiroshi` | Exact `<version>`, floating tags, and separate collection metadata `ghcr.io/wyrd-company/kiroshi-features:latest` |
| Published user documentation | `kiroshi-docs` | `wyrd.foo/docs/kiroshi` | Published by the `wyrd-foo` release hook (`publish-docs.yml`) for `kiroshi-docs` |

Keeping the Feature collection under `wyrd-company/kiroshi-features` prevents the Dev Container collection metadata tag (`:latest`) from overwriting the runnable container image (`wyrd-company/kiroshi:latest`).

## 1. Intentional release units

- **`kiroshi`** (path `.`, bare SemVer tag `{version}`): projects the code version into `packages/service/package.json` and `docs/user/docs.yml` (`/products/kiroshi/version`), and writes `CHANGELOG.md`.
- **`kiroshi-docs`** (path `docs/user`, `depends-on: [kiroshi]`, `release-record: none`, tag `kiroshi-docs@{version}`): projects `/products/kiroshi/docs-version` into `docs/user/docs.yml` and writes `docs/user/CHANGELOG.md`. Docs-only intents publish to `wyrd.foo` and produce a notes-only GitHub Release without cutting a new code release.

- **`kiroshi-feature`** (path `packaging/devcontainer-feature/src/kiroshi`, `release-record: none`, tag `kiroshi-feature@{version}`): projects `/version` into `devcontainer-feature.json` and writes the Feature's `CHANGELOG.md`. It does not depend on `kiroshi`: the Feature installs the latest Kiroshi, so a Kiroshi release needs no Feature release, and a Feature-only release publishes a notes-only GitHub Release without an npm package or Kiroshi image.

Author a pending change intent alongside any user-visible change:

```sh
intentional add --release-unit kiroshi:minor --message "Describe the user-visible change."
```

## 2. Automated release chain flow

1. **Cut (`version.yml`):** after `Checks` passes on `main` with pending intents, `version.yml` runs `intentional plan` and `intentional apply`, commits the projected versions and changelogs to `main`, creates the annotated Intentional tag(s), marks `intentional-release/in-flight`, and dispatches `release.yml`.
2. **Build & stage (`build.yml`):**
   - `build-release` (`.github/actions/build-release`) writes the GitHub Release provenance manifest and `LICENSE`; `collect.sh` adds `SHA256SUMS`.
   - `build-npm` (`.github/actions/build-npm`, Node `26.15.1`) first enforces the pre-publication upstream freshness gate (`node scripts/packaging/check-upstream-freshness.mjs --input release-inputs/v0.1.18.json`), which resolves the latest stable `vX.Y.Z` tag on `pingdotgg/t3code` and fails closed if upstream has moved past the pinned release input (requiring a regenerated release input and repeated acceptance before publishing) or if the stable input carries `upstreamCi.accepted` entries. It then verifies the release input (`scripts/stock-reference.mjs check`), runs `scripts/kiroshi-build.mjs build --checks boot,unit,browser` requiring clean `passed` upstream CI, packs `@wyrd-company/kiroshi` via `scripts/packaging/pack-npm.mjs`, and hands `npm-directory` (tarball + `intentional-release-npm.json` with SHA-256 and SHA-512 digests) to the container build and the Feature smoke test.
   - `build-image` (`.github/actions/build-image`) builds `packaging/container/Dockerfile` from the local staged tarball with strict SHA-256 and SHA-512 checks, pushes only `ghcr.io/wyrd-company/kiroshi:candidate-<commit>`, and waits with bounded backoff via `scripts/packaging/push-candidate-image.mjs` until GHCR serves the candidate manifest with the exact pushed digest.
   - `build-devcontainer-feature` (`.github/actions/build-devcontainer-feature`) stages the Feature and collection and pushes only `candidate-<commit>` tags with `{}` OCI configs via `scripts/packaging/push-devcontainer-feature.mjs`.
   - `stage` uploads staged artifacts to the draft GitHub Release and attests GitHub build provenance for the staged files, container image digest, Feature digest, and collection digest.
3. **Smoke test (`smoke.yml`):** re-checks upstream freshness and verifies `SHA256SUMS` and provenance (`smoke-release`), installs the staged npm tarball through a Verdaccio stand-in registry (`smoke-npm`), pulls and runs the candidate GHCR image by digest (`smoke-image`), and pulls and installs the candidate Dev Container Feature by digest (`smoke-devcontainer-feature`), with the staged tarball when the release carries Kiroshi and otherwise with the latest published Kiroshi.
4. **Production approval (`approve`):** `release.yml` pauses at the GitHub `production` environment (required reviewers, administrator bypass disabled) with zero active runner minutes until a reviewer approves publication. Because the `release-chain` template owns `release.yml` and `publish-*.yml` with no custom hook between `approve` and `publish-*`, the approver must run `node scripts/packaging/check-upstream-freshness.mjs --input release-inputs/v0.1.18.json` (and review the staged build report, release notes, commit SHA, and package digests on the draft release) immediately before clicking **Approve** in the `production` environment. If upstream moved during the approval wait, do not approve: run `abandon.yml`, refresh `release-inputs/`, repeat acceptance, and cut a new release.
5. **Publish (`publish-*.yml` and `publish-docs.yml`):**
   - `publish-github-release` publishes the GitHub Release; `publish-npm` publishes `@wyrd-company/kiroshi` via npm Trusted Publishing (OIDC) and waits until npm serves the exact staged SHA-256/SHA-512 bytes.
   - Only after npm serves the package, `publish-ghcr` and `publish-devcontainer-feature` re-tag the exact already-verified digests on GHCR without rebuilding.
   - The `wyrd-foo` release hook (`publish-docs.yml`) publishes the user documentation and changelog to `wyrd.foo`. When the release carries `kiroshi`, the hook runs after its GitHub Release is public.

A release without `kiroshi` skips the frontend build and the upstream freshness gate, and the approver does not need the freshness check, because nothing in it comes from upstream. The build creates a draft GitHub Release named after the first tag of the release and stages any files on it. Once all publishers and release hooks succeed, the chain removes the staged files and publishes the release with its notes.

## 3. Recovery and retry

A release without `kiroshi`, such as a Feature-only release, contains nothing from upstream. Click **Re-run failed jobs** on it without the freshness check: the publish job tags the digests in its staged descriptor, as before. Do not abandon it because upstream moved, because its cut has already used up its intents, and abandoning does not bring them back.

The rest of this section up to the last paragraph applies to a release that carries `kiroshi`. Before clicking **Re-run failed jobs** on its `release.yml` run after `approve` has already succeeded (because GitHub skips already-succeeded `smoke` and `approve` jobs on a retry), run `node scripts/packaging/check-upstream-freshness.mjs --input release-inputs/v0.1.18.json` immediately before triggering the retry. If upstream has moved past the pinned stable release, do **not** click **Re-run failed jobs**: when no public target has published yet, run `abandon.yml`, refresh `release-inputs/`, repeat acceptance, and cut a new release; when an earlier public target (such as npm or the GitHub Release) already published that version before a downstream GHCR or `wyrd.foo` failure, stop and escalate to the release operator so the remaining targets are not silently published against a stale upstream without refreshing `release-inputs/` and cutting a superseding release.

If the npm build fails a frontend check, read the last 80 lines of the check's log in the failed build step. To reproduce the checks with the release's worker limit, run `node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.18.json --out <empty-directory> --checks boot,unit,browser --workers 2`.

When `check-upstream-freshness.mjs` confirms upstream has not moved, **Re-run failed jobs** safely resumes from the failed step because every publisher is idempotent: npm skips an already-published version whose integrity matches, and GHCR/Feature publishers verify and finish tagging the exact staged digests without rebuilding.

To cancel any release that should not publish, run `abandon.yml`.

If a `Release`, `Version`, or `Abandon release` run fails, times out, or is cancelled and leaves a release needing maintainer intervention, `.github/workflows/notify-stalled-release.yml` (running every 15 minutes on a schedule and on manual dispatch, without modifying any approval or publication gate) opens or comments on a deduplicated GitHub issue with the failed run link, failed job links, and `intentional-release/in-flight` status, assigning and `@`-mentioning the handles in the `RELEASE_ALERT_MAINTAINERS` repository variable or, by default, the `production` environment's required reviewers. Once the release later succeeds or is abandoned (even if a newer release has already started) or a subsequent `Version` / `Abandon release` run succeeds, the workflow comments on and closes that alert issue automatically.

## 4. Local staging and isolated test-registry rehearsal

Before any release-infrastructure change, rehearse a Kiroshi release, a Feature-only release, and a release of both locally against ephemeral loopback registries (which never publish to `registry.npmjs.org` or `ghcr.io` and clean up all containers, images, and temp directories on exit; read-only GET requests for transitive runtime npm dependencies proxy to `registry.npmjs.org` and uncached base images pull from Docker Hub and `ghcr.io`):

```sh
node scripts/packaging/verify-test-registry.mjs
```

You can also run the individual container and Dev Container Feature verification suites locally against Docker:

```sh
node scripts/packaging/verify-container.mjs
node scripts/packaging/verify-devcontainer-feature.mjs
```

`scripts/packaging/release-stage.mjs` and `scripts/packaging/publish-stage.mjs` remain available for local candidate staging and isolated loopback rehearsal; `publish-stage.mjs` refuses public registry hosts by default unless `--allow-live-registry` is explicitly passed.
