# Kiroshi

Kiroshi brings your team's tools into T3 Code Desktop through plugins.

Read the [user documentation on wyrd.foo](https://wyrd.foo/docs/kiroshi) (source in [docs/user/](docs/user/)), or explore the [product vision](docs/concepts/kiroshi.yml) and [plugin host design](docs/technical-designs/plugin-host.yml).

- [Release routine](docs/technical-designs/release-routine.yml) describes how each stock T3 Code release becomes base Kiroshi.
- [Release inputs](release-inputs/README.md) pin each upstream release and explain how to build its stock reference, verify the matching Desktop and open the reference in it.
- [Base Kiroshi](derivation/README.md) is built from a release input by applying Kiroshi's change set: identity, notices, the extension runtime and retention of on-demand assets. It explains the build, its checks, and how to refresh the release and maintain the changes.
- [The Kiroshi service](packages/service/README.md) serves a base Kiroshi build to unmodified T3 Code Desktop as signed assets, with a configuration asset that holds no credential. It explains how to start, share, promote and roll back the service.
- [Frontend transitions](docs/technical-designs/frontend-transitions.yml) describes what a Kiroshi window does across Desktop starts, service restarts, promotions, rollbacks and version changes.
- [Frontend extension contract](docs/specifications/frontend-extensions.yml) ([schema](docs/specifications/frontend-extensions.schema.v1.json)) and [frontend extension runtime](docs/technical-designs/frontend-extension-runtime.yml) define the extension points plugins contribute to and their runtime lifecycle; [frontend extensions](packages/frontend-extensions/README.md) checks the contract, and the [frontend plugin authoring guide](packages/frontend-extensions/AUTHORING.md) explains how to author, register, and wire live frontend contributions.
- [Service contract](docs/specifications/service-contract.yml) ([API schema](docs/specifications/service-contract.api.schema.v1.json), [Agent schema](docs/specifications/service-contract.agent.schema.v1.json)) and [service protocol](docs/technical-designs/service-protocol.yml) define the versioned API every caller uses to reach the Kiroshi Controller and the protocol between the Controller and each Kiroshi Agent; the [service contract package](packages/service-contract/README.md) checks them with conformance fixtures, and the [Kiroshi client](packages/service-client/README.md) depends on that contract alone.
- [Runtime configuration](docs/specifications/configuration.yml) ([schema](docs/specifications/configuration.schema.v1.json)) and [runtime configuration design](docs/technical-designs/runtime-configuration.yml) define YAML configuration files, precedence, mechanically derived environment variables and CLI flags, shared secret sources (`file`, OpenBao/Vault over HTTP(S) and `unix://`, credential helpers, and direct values), and `kiroshi config validate` / `kiroshi config show`.
- [Layered configuration](docs/specifications/layered-configuration.yml) ([schema](docs/specifications/layered-configuration.schema.v1.json)) and [layered configuration engine](docs/technical-designs/layered-configuration-engine.yml) define team base and personal configuration layers, provenance, rollback, and monotonic schema tightening.
- [Plugin packages](docs/specifications/plugin-packages.yml) ([schema](docs/specifications/plugin-packages.schema.v1.json)) and [plugin package lifecycle](docs/technical-designs/plugin-package-lifecycle.yml) define the `kiroshi` package manifest, where plugins are listed from, adding and updating them, single-pin upgrades, owner trust versus user grants, and registry-free Agent installation.
- [Service distribution](docs/technical-designs/service-distribution.yml) describes three planned delivery options.
- [Service roles](docs/technical-designs/service-roles.yml) describes the Kiroshi Controller, which serves the frontend and decides all extension access, the Kiroshi Agents that run plugins alongside T3 Code servers, combined mode, which runs both in one installation, and how T3 Code [connects a person's servers by itself](docs/decisions/connect-servers-automatically.yml).
- [Sign-in](docs/technical-designs/sign-in.yml) describes how a person signs in from Desktop or a browser with nothing to type, how long they stay signed in, and what a sign-in link from someone else can and cannot do.
- [Plugin policies](docs/technical-designs/plugin-policies.yml) describes the Controller's page and where each plugin runs: everywhere it can, or on the places an owner chooses, through policies bound to the Controller, individual Agents or Agent tags.
- [Plugin settings](docs/technical-designs/plugin-settings.yml) describes the plugin list and pages in T3 Code Settings, required plugins, the forms in which owners set values for everyone, its [hybrid settings contract](docs/decisions/hybrid-plugin-settings-contract.yml), [Settings navigation and sign-in placement](docs/decisions/settings-plugins-navigation-and-signin.yml), and [self-consent grants and `config.read` delivery](docs/decisions/plugin-settings-grants-and-config-read.yml).
- [Design](DESIGN.md) says how plugins look and behave inside T3 Code, what belongs in each place, and how Kiroshi's own pages look.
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

Run `task check` from the repository root to run the same checks as pull request CI; see [CONTRIBUTING.md](CONTRIBUTING.md) for local tool setup and git hooks. Use [Task](https://taskfile.dev/) 3.55.0, [uv](https://docs.astral.sh/uv/), [Intentional CLI](https://github.com/wyrd-company/intentional-cli) 0.6.4, Node.js 26.15.1, and the pnpm version pinned in the [frontend extension package](packages/frontend-extensions/package.json). The check lints Markdown and YAML, validates release intents and published user docs, reads public upstream source for documentation citations, checks every integration location of the [Kiroshi change set](derivation/README.md) against the pinned release, runs the script and Kiroshi service tests, and checks the frontend extension package, the service contract package, and the Kiroshi client, each after a frozen install.

Run `node scripts/check-docs.mjs` to check the documents' links, relationships and the upstream source facts listed in `scripts/upstream-claims.json`. Add `--ref <tag>` to see which cited facts differ in another upstream release, or `--repo <git dir>` to read tags, absences and citations from a local clone that holds every tag listed in the claims. Run `node --test scripts/` to test the checks and the stock reference scripts against a synthetic upstream.
