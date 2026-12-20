# Kiroshi release staging and publication runbook

Every Kiroshi release binds ONE accepted git revision, ONE pinned upstream release input (`release-inputs/*.json`), ONE passing check record, release notes, and ONE verified base Kiroshi frontend build across all three delivery formats under the same semantic version:

| Delivery format | Target path | Latest tag role |
| --- | --- | --- |
| npm package | `@wyrd-company/kiroshi` | npm `latest` dist-tag |
| GHCR container image | `ghcr.io/wyrd-company/kiroshi` | Runnable image (`ghcr.io/wyrd-company/kiroshi:latest`) |
| Dev Container Feature | `ghcr.io/wyrd-company/kiroshi-features/kiroshi` | Separate collection metadata (`ghcr.io/wyrd-company/kiroshi-features:latest`) |

Keeping the Feature collection under `wyrd-company/kiroshi-features` prevents the Dev Container collection metadata tag (`:latest`) from overwriting the runnable container image (`wyrd-company/kiroshi:latest`), regardless of whether the image or the Feature is published first.

## 1. Stage a release candidate

From a clean checkout of the accepted revision, first run `task check` and build the verified base Kiroshi frontend with `node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.17.json --out <build-out>`, which produces `<build-out>/report.json` (`kind: "kiroshi-build"`, `result: "passed"`) and `<build-out>/source/apps/web/dist`. Record the passing repository checks in a JSON file that explicitly names the 40-character git `revision` and records `{"status":"passed"}` for every required check (`docs`, `scripts`, `service`, `changeSet`, `frontendExtensions`, `serviceContract`, `serviceClient`):

```json
{
  "revision": "<40-char-git-sha>",
  "docs": { "status": "passed" },
  "scripts": { "status": "passed" },
  "service": { "status": "passed" },
  "changeSet": { "status": "passed" },
  "frontendExtensions": { "status": "passed" },
  "serviceContract": { "status": "passed" },
  "serviceClient": { "status": "passed" }
}
```

Then stage the candidate across all three formats:

```sh
node scripts/packaging/release-stage.mjs stage \
  --version <semver> \
  --frontend-dist <build-out>/source/apps/web/dist \
  --derivation-report <build-out>/report.json \
  --release-input release-inputs/v0.1.17.json \
  --checks <path-to-checks.json> \
  --notes <path-to-RELEASE_NOTES.md> \
  --out <scratch-stage-dir>
```

Staging validates that `--checks` carries the exact git revision and that `--frontend-dist` matches the passing `--derivation-report`'s revision, release input SHA-256, file count, and output SHA-256 before producing:

- `npm/wyrd-company-kiroshi-<version>.tgz` and `npm/npm-artifact.json` (with compiled pure-ESM `@wyrd-company/kiroshi-service-contract` bundled, `frontend/dist/`, `frontend/provenance.json`, `LICENSE`, `NOTICE.txt`, SHA-256, and SHA-512 SRI integrity).
- `feature/devcontainer-feature-kiroshi-<version>.tgz` and `feature/devcontainer-collection.json` pinned to the exact npm version, SHA-512 integrity, and target npm registry.
- `derivation-report.json`, `checks.json`, `RELEASE_NOTES.md`, and `release-manifest.json` binding the git revision, release input SHA-256, derivation output digest, and all three format digests.

## 2. Verify before publishing (refusing moved inputs and incomplete releases)

Run verification against the staged manifest before touching any registry:

```sh
node scripts/packaging/release-stage.mjs verify --manifest <scratch-stage-dir>/release-manifest.json
```

Verification inspects the actual packed npm `package.json`, embedded `frontend/provenance.json`, archived `devcontainer-feature.json`, `devcontainer-collection.json`, derivation report, checks record, release notes, and release input, failing closed when:

- The git working tree is dirty or `HEAD` has moved away from `kiroshiRevision`.
- The pinned `release-inputs/*.json` file changed since staging or differs from the derivation report.
- Any required check is missing or not `passed`, or `checks.revision` is missing or differs from `kiroshiRevision`.
- The packed npm tarball, embedded `provenance.json`, archived `devcontainer-feature.json`, or `devcontainer-collection.json` diverges from the release version, npm SHA-512 integrity, derivation build digest, or configured npm registry.
- The container image and Feature collection share the same OCI repository namespace.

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

1. `npm`: publishes `@wyrd-company/kiroshi@<version>` under the `staging` dist-tag (leaving npm `latest` untouched until all formats succeed). Before PUTting or on HTTP `409`, it reconciles any already-published version against the staged SHA-512 integrity, resuming on an exact match and refusing a conflicting version.
2. `image` and `feature` (in either `--order image-first` or `--order feature-first`): builds the GHCR container image directly from the npm registry with BOTH `KIROSHI_TARBALL_SHA256` and `KIROSHI_PACKAGE_INTEGRITY` enforced and pushes `wyrd-company/kiroshi:<version>`; pushes the Dev Container Feature OCI artifact to `wyrd-company/kiroshi-features/kiroshi:<version>`.
3. `promoteLatest`: ONLY after all three pinned artifacts succeed, promotes `wyrd-company/kiroshi:latest`, `wyrd-company/kiroshi-features:latest` (collection metadata), and npm `dist-tags.latest`, and marks `publish-state.json` `completed: true`.

If any stage fails partway:

- Neither npm `latest` nor either OCI `:latest` tag is updated and the release is not advertised as complete.
- Fix the underlying registry or network issue without modifying the git revision or release input.
- Re-run the exact same `publish-stage.mjs` command pointing at the same `release-manifest.json` and the exact same npm and OCI registry URLs. Checkpoints bind the normalized npm and OCI destinations, the Feature's configured npm registry, the revision, and all artifact digests, refusing any mismatched retry before skipping stages.
- If the candidate itself is defective, discard the stage directory, fix the code on a new revision, bump to a new semantic version, and stage fresh artifacts; never overwrite an already-published version tag.
