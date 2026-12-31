# Kiroshi

Kiroshi derives a custom T3 Code web frontend from pinned stock upstream releases with additive extension points, and ships a Node.js plugin-host service (Controller and Agents) that serves the signed frontend and runs JavaScript and WebAssembly plugins. Read the [product vision](docs/concepts/kiroshi.yml) and [terms](docs/terms/) for domain vocabulary, and [README.md](README.md) for the index of design documents and package READMEs.

## Orient

```tree
.
├── derivation/       # Upstream change set, Kiroshi web runtime/identity files, branding review, and synthetic fixtures
├── docs/             # Vision, specifications, technical designs, assumptions, risks, spikes, and terms
├── packages/         # Kiroshi packages: frontend-extensions, service, service-contract, service-client
├── release-inputs/   # Pinned upstream T3 Code release inputs (tag, commit, tree, toolchain, digests, build env)
└── scripts/          # Derivation build, stock reference, release-input, docs, and unit tests
```

- Run `task check` before pushing; [Taskfile.yml](Taskfile.yml) defines the exact sequence that pull request CI runs.
- Read [derivation/README.md](derivation/README.md) when editing `derivation/` or refreshing a release input, and [packages/service/README.md](packages/service/README.md) when changing the plugin-host service.
- Do not edit generated upstream checkouts inside temporary build directories and expect changes to persist; every upstream edit belongs in [derivation/change-set.mjs](derivation/change-set.mjs) or `derivation/web/`.

## Who things belong to

Kiroshi is for a team that works in the same threads. Give everything the owner it is about, and go down this list only with a reason:

1. **The thread** owns what is made in it or attached to it, and every call a coding agent makes. Everyone who can open the thread sees the same.
2. **The team** owns what a plugin knows or does that is not about one thread. This is the default when there is no thread.
3. **A person** owns two things only: how their own window looks, and what is theirs by nature, such as their name, their keys and their passwords.

Do not add a person to a call, a tool, a trigger or stored data because the code has a place for one. Code that needs a person where this list says thread or team is what has to change. The [ownership decision](docs/decisions/thread-and-team-own-things.yml) gives the reasons and what it changes.

## What people see

Read [DESIGN.md](DESIGN.md) before you change or review anything that people see, in T3 Code or on the Controller. It holds the rules for plugins and for Kiroshi's own pages. When a rule turns out wrong, change it there in the same pull request.

## Testing policy

Keep verification fast, layered, and proportional to what changed. Upstream `apps/web` already maintains `boot`, `unit`, and Playwright `browser` test suites that verify inherited stock UI behavior; Kiroshi's own tests focus on Kiroshi's derivation, extension points, and plugin-host service.

### Three-tier compatibility-check triggers

1. **Every PR (fast):** run `task check` (documentation links and upstream claims, fast unit tests in `scripts/`, `scripts/kiroshi-build.mjs check` anchor and branding checks without building upstream, and unit/integration tests for the changed `packages/*`).
2. **Only when `derivation/`, `packages/frontend-extensions/`, or `release-inputs/` changes:** run the full derivation build plus upstream `apps/web`'s `boot`, `unit`, and Playwright `browser` suites (`node scripts/kiroshi-build.mjs build --input <release-input> --out <scratch-dir> --checks boot,unit,browser`). Service-only, policy, MCP, and packaging PRs skip upstream compatibility builds and upstream browser checks completely.
3. **Only at a Desktop version bump or final epic acceptance:** run one thin live Electron Desktop smoke check confirming unmodified stock Desktop loads the signed Kiroshi bundle and renders an extension point.

### What to write and what to avoid

- Write focused unit and integration tests in `packages/` for Kiroshi's own extension points, contracts, client, and plugin-host service (using synthetic OIDC providers, clients, and servers), and in `scripts/` for the derivation build and release-input tooling.
- Rely on upstream `apps/web`'s `boot`, `unit`, and Playwright `browser` suites for inherited UI behavior rather than duplicating UI parity walks in custom scripts.
- Do not build redundant live-Desktop or multi-container verification harnesses; they are slow, brittle, and duplicate coverage already provided by upstream suites and focused service tests. Reserve live Electron Desktop runs strictly for the single thin smoke check in tier 3.
- Add extra tests only when a real defect, edge case, or integration gap proves they are needed.

## Thar be Dragons

- Put the exact Node.js version pinned in the active `release-inputs/*.json` and [.github/workflows/checks.yml](.github/workflows/checks.yml) first on `PATH` when running `task check` or build scripts, because `scripts/stock-reference.mjs` and `scripts/kiroshi-build.mjs` reject mismatched Node.js versions.
- Keep prose unwrapped across all Markdown and YAML files (one paragraph, list item, or YAML string per line).
- When editing or removing upstream GitHub links in `docs/`, check [scripts/upstream-claims.json](scripts/upstream-claims.json) and run `node scripts/check-docs.mjs`, which fails if any listed claim URL is no longer cited in `docs/` or `README.md`.
