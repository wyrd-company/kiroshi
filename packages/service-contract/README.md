# Kiroshi service contract

`@wyrd-company/kiroshi-service-contract` holds the TypeScript form of the [service contract](../../docs/specifications/service-contract.yml): the versioned API every caller uses to reach the Kiroshi Controller, and the protocol between the Controller and each Kiroshi Agent. The JSON Schemas [service-contract.api.schema.v1.json](../../docs/specifications/service-contract.api.schema.v1.json) and [service-contract.agent.schema.v1.json](../../docs/specifications/service-contract.agent.schema.v1.json) beside the specification define every value; this package generates its types, codes and reasons from them, and adds the reference rules and the conformance fixtures every implementation runs.

| Path | Holds |
| --- | --- |
| [`src/schema.generated.ts`](src/schema.generated.ts) | Types, enumerations and patterns generated from both schemas. Do not edit it or `src/schemas.generated.ts`: change a schema and run `pnpm generate`. |
| [`src/schemas.generated.ts`](src/schemas.generated.ts), [`src/validate.ts`](src/validate.ts) | The published schemas, with the layered configuration they refer to, embedded by the generator, and `isApiValue` and `isAgentValue`, which check a value against them with no dependency. The checker implements the keywords the schemas use and refuses to load a schema that uses any other; the wire test compares it with Ajv on every fixture value and on broken and extended copies of each. |
| [`src/versions.ts`](src/versions.ts), [`src/names.ts`](src/names.ts), [`src/ranges.ts`](src/ranges.ts) | Contract versions and the rule that accepts one, qualified operation names, the order of package versions, and the range grammar runtime requirements use. |
| [`src/model.ts`](src/model.ts) | The form in which an implementation presents its records to the rules. |
| [`src/decide.ts`](src/decide.ts) | `decideCall` and `decideSubscription`: the access decision, in its order, before anything is dispatched. |
| [`src/configuration.ts`](src/configuration.ts), [`src/packages.ts`](src/packages.ts) | Layered configuration: plugin settings schemas, how a team base tightens them, what an owner decides beside it, resolution, provenance and rollback; and plugin manifests, trust, pins and host operation inputs. |
| [`src/assignment.ts`](src/assignment.ts), [`src/changes.ts`](src/changes.ts) | Effective assignment with the bindings that explain it, what each user may see, and owner changes with their confirmations and refusals. |
| [`src/adding.ts`](src/adding.ts) | Where a plugin can run and what its code can reach there, the requests that add and update it as one change, and the targets that cannot run a newer version. |
| [`src/setup.ts`](src/setup.ts) | Who has set up a required plugin, and whether signing in comes before everything else. |
| [`src/signin.ts`](src/signin.ts), [`src/people.ts`](src/people.ts) | What finishing a sign-in answers in each state of its attempt, and signing a person out everywhere. |
| [`src/earlier.ts`](src/earlier.ts) | What a caller of an earlier API version reads of policies, bindings, the assignment, the published plugins and the connections of a plugin, and which requests about plugins its version defines. |
| [`src/reads.ts`](src/reads.ts), [`src/calls.ts`](src/calls.ts), [`src/results.ts`](src/results.ts) | What each kind of caller may read, call IDs and cancellation kept per caller, and releasing a result only when it matches its operation. |
| [`src/protocol.ts`](src/protocol.ts), [`src/routing.ts`](src/routing.ts) | The order of Agent protocol messages, as a checker over transcripts, and which connection carries what. |
| [`src/sessions.ts`](src/sessions.ts), [`src/journal.ts`](src/journal.ts), [`src/jobs.ts`](src/jobs.ts), [`src/events.ts`](src/events.ts) | Pairing sessions at their holder, worker start and recovery, job records, and event delivery. |
| [`conformance/`](conformance/) | The synthetic world of the plugin policies walkthrough, the fixtures, and `runConformance`, which runs every fixture against an implementation of the rules. |
| [`test/`](test/) | Schema checks, wire-value checks of every fixture, the range grammar against npm's results, and the conformance suite against the reference rules. |
| [`tools/`](tools/) | The type generator and the dependency boundary check. |

## Use

A caller imports types and constants from the package entry:

```ts
import { API_VERSION, API_VERSION_HEADER } from "@wyrd-company/kiroshi-service-contract";
import type { CallRequest, ApiError } from "@wyrd-company/kiroshi-service-contract";
```

An implementation runs the conformance suite with its own rules, which must give the same results as the reference:

```ts
import { test } from "node:test";
import { runConformance } from "@wyrd-company/kiroshi-service-contract/conformance";

runConformance(serviceRules, test, { validate: (schema, value) => ajv.validate(schema, value) });
```

`serviceRules` implements `ContractImplementation`: the access decision, reads, call IDs and result release, assignment, changes, adding and updating a plugin, who has set one up, what a person reads of a team base and a backend of `config.read`, what an earlier API version is given, finishing a sign-in, signing a person out, the holder's session rules, worker start and recovery, job records, event delivery and routing. `runConformance` also takes a JSON Schema 2020-12 validator, which result checks use for each operation's result schema; the contract's own values are checked with the package's own checker. The Agent protocol transcripts are exported too: an implementation replays them, producing one side's messages from the other's, and checks its own recorded connections with `checkTranscript`. Later work adds its cases to these fixtures, and every implementation runs them.

The package exports TypeScript source with erasable syntax only, so Node.js runs it directly from a linked checkout and a bundler compiles it with the code that uses it.

## Checks

The package installs on its own with its own lockfile and `pnpm-workspace.yaml`. Its only dependencies are development dependencies: TypeScript and the Node.js types, and Ajv for validating against the schemas in tests.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs `pnpm check:generated`, `pnpm typecheck`, `pnpm check:boundaries` and `pnpm test`. The boundary check fails when the package declares a runtime dependency or exports more than its entry and its conformance suite, when `src/` cannot compile without ambient types or resolves anything outside itself, when `conformance/` resolves anything but `src/`, itself and Node.js's types, or when either loads a module dynamically.
