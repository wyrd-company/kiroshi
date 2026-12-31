# Kiroshi frontend extensions

This package holds the TypeScript form of the [frontend extension contract](../../docs/specifications/frontend-extensions.yml): the extension points a plugin's browser bundle contributes to in the Kiroshi frontend, and the rules the extension runtime applies to them. Authors read [Show a plugin in T3 Code](../../docs/user/plugin-interface.md), and [AUTHORING.md](AUTHORING.md) says how to take pictures of a plugin beside T3 Code's rows. The contract's values are defined by the JSON Schema [frontend-extensions.schema.v1.json](../../docs/specifications/frontend-extensions.schema.v1.json) beside the specification, and this package generates its data types and limits from it.

| Path | Holds |
| --- | --- |
| [`src/contract.ts`](src/contract.ts) | The one TypeScript contract. It re-exports the generated data types and limits and adds the callable members: mount contexts, instances, host calls and field observers. |
| [`src/schema.generated.ts`](src/schema.generated.ts) | Data types, enumerations and limits generated from the schema. Do not edit it: change the schema and run `pnpm generate`. |
| [`src/registry.ts`](src/registry.ts) | `createRegistry` validates plugin definitions and orders contributions. `checkIntegration` checks an integration edit's declared point and version. |
| [`src/scope.ts`](src/scope.ts) | Scope builders that copy only the contract's members, and `threadKey`. |
| [`src/lifecycle.ts`](src/lifecycle.ts) | `hostView` mounts, updates, focuses, suspends and disposes a view contribution and contains its errors. |
| [`src/checks.ts`](src/checks.ts) | `askMessageChecks` asks message checks about the messages a person sends, within two seconds. |
| [`src/fields.ts`](src/fields.ts) | `hostThreadField` and thread field display, grouping and filtering. |
| [`src/routing.ts`](src/routing.ts) | `pageHref` and `parsePageHref` for sidebar page routes. |
| [`fixtures/`](fixtures/) | Synthetic plugins. `synthetic-plugin.ts` is the pinned synthetic contribution for every extension point, and `spec-example.ts` is the specification's example. |
| [`test/`](test/) | Tests, including schema conformity in `schema.test.ts`, the fake DOM they mount into and compile-time checks in `types.check.ts`. |
| [`tools/generate-contract.ts`](tools/generate-contract.ts) | Generates `src/schema.generated.ts`, and with `--check` fails when it differs. |
| [`tools/check-boundaries.ts`](tools/check-boundaries.ts) | The dependency boundary check. [`tools/imports.ts`](tools/imports.ts) finds imports, re-exports, `import("…")` calls and type expressions and `require` calls by syntax for it. |

## Use

A plugin imports types only:

```ts
import type { FrontendPluginDefinition } from "@wyrd-company/kiroshi-frontend-extensions";
```

The extension runtime and the release routine's integration edits import the functions from the package entry, [`src/index.ts`](src/index.ts). The package exports TypeScript source with erasable syntax only, so Node.js runs it directly and a bundler compiles it with the web app.

## Checks

The package installs on its own with its own lockfile and `pnpm-workspace.yaml`. Its only dependencies are development dependencies: TypeScript and the Node.js types for type checking, and Ajv for validating against the schema in tests.

```sh
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs `pnpm check:generated`, `pnpm typecheck`, `pnpm check:boundaries` and `pnpm test`. The boundary check fails when the package declares a runtime dependency, when a module in `src/` imports anything outside `src/`, when a name or string in `src/` names a credential, or when a fixture keeps an import after its types are stripped or imports types from anything other than the package entry.
