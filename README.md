# Kiroshi

Kiroshi brings your team's tools into T3 Code Desktop through plugins.

Read the [user documentation on wyrd.foo](https://wyrd.foo/docs/kiroshi) (source in [docs/user/](docs/user/)), or explore the [product vision](docs/concepts/kiroshi.yml) and [plugin host design](docs/technical-designs/plugin-host.yml).

- [Release routine](docs/technical-designs/release-routine.yml) describes how each stock T3 Code release becomes base Kiroshi.
- [Release inputs](release-inputs/README.md) pin each upstream release and explain how to build its stock reference, verify the matching Desktop and open the reference in it.
- [Base Kiroshi](derivation/README.md) is built from a release input by applying Kiroshi's change set: identity, notices, the extension runtime and retention of on-demand assets. It explains the build, its checks, and how to refresh the release and maintain the changes.
- [The Kiroshi service](packages/service/README.md) serves a base Kiroshi build to unmodified T3 Code Desktop as signed assets, with a configuration asset that holds no credential. It explains how to start, share, promote and roll back the service.
- [Frontend transitions](docs/technical-designs/frontend-transitions.yml) describes what a Kiroshi window does across Desktop starts, service restarts, promotions, rollbacks and version changes.
- [Frontend extension contract](docs/specifications/frontend-extensions.yml) specifies the extension points plugins contribute to, [frontend extensions](packages/frontend-extensions/README.md) defines and checks it, and the [frontend plugin authoring guide](packages/frontend-extensions/AUTHORING.md) explains how to author, register, and wire live frontend contributions.
- [Service contract](docs/specifications/service-contract.yml) specifies the versioned API every caller uses to reach the Kiroshi Controller and the messages between the Controller and each Kiroshi Agent, and the [service contract package](packages/service-contract/README.md) defines and checks it with conformance fixtures. The [Kiroshi client](packages/service-client/README.md) is the independent TypeScript client, and it depends on that contract alone.
- [Runtime configuration](docs/specifications/configuration.yml) specifies YAML configuration files, precedence, mechanically derived environment variables and CLI flags, shared secret sources (`file`, OpenBao/Vault over HTTP(S) and `unix://`, credential helpers, and direct values), and `kiroshi config validate` / `kiroshi config show`.
- [Service distribution](docs/technical-designs/service-distribution.yml) describes three planned delivery options.
- [Service roles](docs/technical-designs/service-roles.yml) describes the Kiroshi Controller, which serves the frontend and decides all extension access, the Kiroshi Agents that run plugins alongside T3 Code servers, and combined mode, which runs both in one installation.
- [Plugin policies](docs/technical-designs/plugin-policies.yml) describes how the Controller's web UI installs plugins, collects them into policies and binds those policies to the Controller, individual Agents or Agent tags.
- [Plugin settings](docs/technical-designs/plugin-settings.yml) describes the `Settings → Plugins` section inside T3 Code Settings, its [hybrid settings contract](docs/decisions/hybrid-plugin-settings-contract.yml), [Settings navigation and sign-in placement](docs/decisions/settings-plugins-navigation-and-signin.yml), and [self-consent grants and `config.read` delivery](docs/decisions/plugin-settings-grants-and-config-read.yml).
- [Terms](docs/terms/) define the language of the design.
- [Assumptions](docs/assumptions/) and [experiments](docs/spikes/) distinguish what we expect from what we have verified.
- [Risks](docs/risks/) describe what could go wrong and how to respond. Likelihood and impact are initial estimates on a scale from 1 to 5.

## Releases

| Delivery format | Package or registry path | Guide |
| --- | --- | --- |
| npm package | `@wyrd-company/kiroshi` | [npm packaging and operations](docs/packaging/npm.md) |
| GitHub Container Registry image | `ghcr.io/wyrd-company/kiroshi` | [GHCR container image deployment](docs/packaging/container-image.md) |
| Dev Container Feature | `ghcr.io/wyrd-company/kiroshi-features/kiroshi` | [Dev Container Feature guide](docs/packaging/devcontainer-feature.md) |
| Published documentation | `wyrd.foo/docs/kiroshi` | [User documentation source](docs/user/docs.yml) |

Each format runs the Kiroshi Controller alone, a Kiroshi Agent alongside a T3 Code server, or both in combined mode, which is the complete standalone installation. Releases are versioned with Intentional and built, smoke-tested, gated, and published through Intentional Release (`release-chain`); see the [release runbook](docs/packaging/release-runbook.md).

## Checks

Run `task check` from the repository root to run the same checks as pull request CI; see [CONTRIBUTING.md](CONTRIBUTING.md) for local tool setup and git hooks. Use [Task](https://taskfile.dev/) 3.55.0, [uv](https://docs.astral.sh/uv/), [Intentional CLI](https://github.com/wyrd-company/intentional-cli) 0.6.4, Node.js 26.14.0, and the pnpm version pinned in the [frontend extension package](packages/frontend-extensions/package.json). The check lints Markdown and YAML, validates release intents and published user docs, reads public upstream source for documentation citations, checks every integration location of the [Kiroshi change set](derivation/README.md) against the pinned release, runs the script and Kiroshi service tests, and checks the frontend extension package, the service contract package, and the Kiroshi client, each after a frozen install.

Run `node scripts/check-docs.mjs` to check the documents' links, relationships and the upstream source facts listed in `scripts/upstream-claims.json`. Add `--ref <tag>` to see which cited facts differ in another upstream release, or `--repo <git dir>` to read tags, absences and citations from a local clone that holds every tag listed in the claims. Run `node --test scripts/` to test the checks and the stock reference scripts against a synthetic upstream.
