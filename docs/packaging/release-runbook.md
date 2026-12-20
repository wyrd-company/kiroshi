# Kiroshi release staging and publication runbook

Every Kiroshi release binds ONE accepted git revision, ONE pinned upstream release input (`release-inputs/*.json`), ONE passing check record, release notes, and ONE verified base Kiroshi frontend build across all three delivery formats under the same semantic version:

| Delivery format | Target path | Latest tag role |
| --- | --- | --- |
| npm package | `@wyrd-company/kiroshi` | npm `latest` dist-tag |
| GHCR container image | `ghcr.io/wyrd-company/kiroshi` | Runnable image (`ghcr.io/wyrd-company/kiroshi:latest`) |
| Dev Container Feature | `ghcr.io/wyrd-company/kiroshi-features/kiroshi` | Separate collection metadata (`ghcr.io/wyrd-company/kiroshi-features:latest`) |

Keeping the Feature collection under `wyrd-company/kiroshi-features` prevents the Dev Container collection metadata tag (`:latest`) from overwriting the runnable container image (`wyrd-company/kiroshi:latest`), regardless of whether the image or the Feature is published first.

## 1. Stage a release candidate

From a clean checkout of the accepted revision (after `task check` and the release build have passed and produced `checks.json`, `RELEASE_NOTES.md`, and the verified frontend `dist/`):

```sh
node scripts/packaging/release-stage.mjs stage \
  --version <semver> \
  --frontend-dist <path-to-verified-dist> \
  --release-input release-inputs/v0.1.17.json \
  --checks <path-to-checks.json> \
  --notes <path-to-RELEASE_NOTES.md> \
  --out <scratch-stage-dir>
```

Staging produces:

- `npm/wyrd-company-kiroshi-<version>.tgz` and `npm/npm-artifact.json` (with compiled pure-ESM `@wyrd-company/kiroshi-service-contract` bundled, `frontend/dist/`, `frontend/provenance.json`, `LICENSE`, `NOTICE.txt`, SHA-256, and SHA-512 SRI integrity).
- `feature/devcontainer-feature-kiroshi-<version>.tgz` and `feature/devcontainer-collection.json` pinned to the exact npm version and SHA-512 integrity.
- `release-manifest.json` binding the git revision, release input SHA-256, check record, release notes, and all three format digests.

## 2. Verify before publishing (refusing moved inputs and incomplete releases)

Run verification against the staged manifest before touching any registry:

```sh
node scripts/packaging/release-stage.mjs verify --manifest <scratch-stage-dir>/release-manifest.json
```

Verification fails closed and blocks publication when:

- The git working tree is dirty or `HEAD` has moved away from `kiroshiRevision`.
- The pinned `release-inputs/*.json` file changed since staging.
- Any required check (`docs`, `scripts`, `service`, `changeSet`, `frontendExtensions`, `serviceContract`, `serviceClient`) is missing or not `passed`, or its recorded revision differs from `kiroshiRevision`.
- Release notes, npm tarball, Feature archive, or collection metadata are missing or fail digest checks.
- The container image or Dev Container Feature diverges from the staged npm version or SHA-512 integrity, or shares the same repository namespace.

## 3. Rehearse against isolated local test registries

Before any human-authorized live publication, run the full isolated test-registry verification (which uses an ephemeral loopback npm registry and an ephemeral `registry:2` container on `127.0.0.1` and cleans up every container, image, and temp directory on exit):

```sh
node scripts/packaging/verify-test-registry.mjs
```

`scripts/packaging/publish-stage.mjs` refuses `registry.npmjs.org`, `ghcr.io`, `docker.io`, and any non-loopback registry host by default unless `--allow-live-registry` is explicitly passed. Never pass `--allow-live-registry` from automated PR or epic verification runs.

You can also run the individual format live checks against Docker:

```sh
node scripts/packaging/verify-container.mjs
node scripts/packaging/verify-devcontainer-feature.mjs
```

## 4. Publish and recover from a failed stage

`scripts/packaging/publish-stage.mjs` publishes in four checkpointed stages recorded in `<scratch-stage-dir>/publish-state.json`:

1. `npm`: publishes `@wyrd-company/kiroshi@<version>` to the npm registry first so both container formats can consume the exact published version and SHA-512 integrity.
2. `image` and `feature` (in either `--order image-first` or `--order feature-first`): builds the GHCR container image directly from the npm registry with `KIROSHI_PACKAGE_INTEGRITY` enforced and pushes `wyrd-company/kiroshi:<version>`; pushes the Dev Container Feature OCI artifact to `wyrd-company/kiroshi-features/kiroshi:<version>`.
3. `promoteLatest`: ONLY after all three pinned artifacts succeed, pushes `wyrd-company/kiroshi:latest` and `wyrd-company/kiroshi-features:latest` (collection metadata) and marks `publish-state.json` `completed: true`.

If any stage fails partway:

- Neither `:latest` tag is updated and the release is not advertised as complete.
- Fix the underlying registry or network issue without modifying the git revision or release input.
- Re-run the exact same `publish-stage.mjs` command pointing at the same `release-manifest.json`. It re-verifies every digest, skips stages already marked `passed` for that exact revision and npm integrity, completes the remaining stages, and only then promotes `:latest`.
- If the candidate itself is defective, discard the stage directory, fix the code on a new revision, bump to a new semantic version, and stage fresh artifacts; never overwrite an already-published version tag.
