# Kiroshi

Kiroshi brings your team's tools into T3 Code Desktop through plugins.

Read the [product vision](docs/concepts/kiroshi.yml) or explore the [plugin host design](docs/technical-designs/plugin-host.yml).

- [Release routine](docs/technical-designs/release-routine.yml) describes how each stock T3 Code release becomes base Kiroshi.
- [Frontend transitions](docs/technical-designs/frontend-transitions.yml) describes what a Kiroshi window does across Desktop starts, service restarts, promotions, rollbacks and version changes.
- [Service distribution](docs/technical-designs/service-distribution.yml) describes three planned delivery options.
- [Service roles](docs/technical-designs/service-roles.yml) describes the Kiroshi Controller, which serves the frontend and decides all extension access, the Kiroshi Agents that run plugins alongside T3 Code servers, and combined mode, which runs both in one installation.
- [Plugin policies](docs/technical-designs/plugin-policies.yml) describes how the Controller's web UI installs plugins, collects them into policies and binds those policies to the Controller, individual Agents or Agent tags.
- [Terms](docs/terms/) define the language of the design.
- [Assumptions](docs/assumptions/) and [experiments](docs/spikes/) distinguish what we expect from what we have verified.
- [Risks](docs/risks/) describe what could go wrong and how to respond. Likelihood and impact are initial estimates on a scale from 1 to 5.

## Planned releases

| Delivery format | Package or registry path |
| --- | --- |
| npm package | `@wyrd-company/kiroshi` |
| GitHub Container Registry image | `ghcr.io/wyrd-company/kiroshi` |
| Dev Container Feature | `ghcr.io/wyrd-company/kiroshi-features/kiroshi` |

Each format runs the Kiroshi Controller alone, a Kiroshi Agent alongside a T3 Code server, or both in combined mode, which is the complete standalone installation.

## Checks

Run `node scripts/check-docs.mjs` to check the documents' links, relationships and the upstream source facts listed in `scripts/upstream-claims.json`. Add `--ref <tag>` to see which cited facts differ in another upstream release, or `--repo <git dir>` to read tags, absences and citations from a local clone that holds every tag listed in the claims. Run `node --test scripts/` to test the check against a synthetic upstream.
