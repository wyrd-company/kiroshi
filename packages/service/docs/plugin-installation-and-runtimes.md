# Kiroshi plugin installation, trust controls and backend runtimes

This guide covers how Kiroshi installs, validates, trusts and pins [plugin packages](../../../docs/specifications/plugin-packages.yml), how owner trust differs from per-user permission grants, what operating system privileges each backend runtime can reach on every target, and how both JavaScript and standalone WebAssembly backends execute.

## Package sources and disabled lifecycle scripts

The Controller package manager (`@wyrd-company/kiroshi-service/plugins`) installs packages from four sources:

- **Public npm-compatible registry** (`kind: "public-registry"`): fetches package metadata and tarballs over HTTP or HTTPS without credentials.
- **Private npm-compatible registry** (`kind: "private-registry"`): sends `Authorization: Bearer <token>` only to the configured registry origin and refuses HTTP redirects so credentials never cross to another host. Registry tokens stay strictly in memory on the Controller and are never written to `plugins.json` or sent to Agents.
- **GitHub organization** (`kind: "github-organization"`): only for a package that the Controller listed itself, as [below](#plugins-of-a-github-organization) describes.
- **Local development directory** (`kind: "local"`): packs the directory (rejecting symbolic links and special files, and excluding npm/package-manager credential files such as `.npmrc`, `.yarnrc`, `.pnpmrc`, `.netrc` and `.env*`) into a deterministic SHA-512 hashed tarball on the Controller.

Kiroshi disables every npm lifecycle script (`preinstall`, `install`, `postinstall`, `prepare`, `prepack`, `postpack`, `prepublish`, `prepublishOnly`, `publish`, `postpublish`, `preuninstall`, `uninstall`, `postuninstall`) during staging, packing, Controller installation and registry-free Agent installation. Detected script names are surfaced in the staging report (`lifecycleScriptsDetected`) for owner inspection and never executed.

## Find published plugins on npm

With the owner session and `Kiroshi-Api-Version: 1.2` header, call `GET /api/plugin-catalog` to list plugins whose latest release has a valid Kiroshi manifest and the `kiroshi-plugin` keyword. Add `?query=` to search by words or enter an exact package name to find a package without the keyword. Each result shows its npm scope or maintainers. A repository link appears when npm has provenance that matches the published release and its SHA-512 digest. If npm refuses the request or the Controller cannot reach it, the source state is `unreachable`. The Controller page says “npm is not available right now” and offers **Try again**. Installed plugins continue working.

Send the result's `source`, `packageName` and `version` to `POST /api/plugins/stage` with the same header. The Controller checks that release without running its code and returns the permissions, target choices and exposure for review. For these npm packages, metadata requests take no redirects and tarball requests can take up to three HTTPS redirects within `registry.npmjs.org`.

## Plugins of a GitHub organization

[`src/extensions/plugin-sources.mjs`](../src/extensions/plugin-sources.mjs) keeps the organizations that owners add, with the record of each token in `<state>/controller/plugin-sources.json` (mode 600). The [stored secrets](../src/extensions/stored-secrets.mjs) keep the token itself. A token is tried with a listing before it is kept, and read again for each use.

[`src/plugins/github-catalog.mjs`](../src/plugins/github-catalog.mjs) lists an organization: the names of its npm packages from `https://api.github.com`, then the metadata of each from `https://npm.pkg.github.com`, four at a time. GitHub's metadata leaves out the `kiroshi` manifest, so a package with the keyword `kiroshi-plugin` is downloaded, and its `package.json` is read once the bytes match the SHA-512 hash in the metadata. What was read is kept by that hash.

| Address | Gets the token |
| --- | --- |
| `https://api.github.com`, `https://npm.pkg.github.com` | yes |
| A host under `githubusercontent.com`, over HTTPS on its default port | no. Downloads are sent on to it |
| Any other, such as one that a package names for itself or for a locked dependency | no request is sent |

Listings and metadata follow no redirect. A download follows at most three, and each address is checked against the table again. `takesToken` and `serves` in [`src/plugins/sources.mjs`](../src/plugins/sources.mjs) are these two rules.

An answer of 401 or 403 to the token, or of 404 to the listing, makes the source `refused` in the list. One package that GitHub keeps closed is left out. 429, and 403 with `Retry-After` or `X-RateLimit-Remaining: 0`, count as GitHub that wants no more requests: the source is `unreachable`, and the listing stops there.

## Find newer versions

[`src/extensions/updates.mjs`](../src/extensions/updates.mjs) asks for the `latest` version of each installed plugin at the source its package came from, which is `https://registry.npmjs.org` or an organization that is still among the sources: once the startup validation is done, every six hours, and when a service owner reads `GET /api/plugins`, then at most every 15 minutes for each package. It asks for one package after another. When a source wants no more requests, its other packages are left out of the look and nothing asks it again before the time that it gave, or before the next regular look without one. The other sources go on. What was found is kept in memory by source and name, and stays when a source does not answer. A version higher than the pinned one is the plugin's `update` in `GET /api/plugins`, and a change of it is the `update_changed` event on the `plugins` topic, both for service owners alone.

## Ask what is left to do on a host

[`src/extensions/checks.mjs`](../src/extensions/checks.mjs) runs the operation that a manifest names as `kiroshi.backend.check`, on each target where the plugin is active: once it is active there, again when the Agent or its server was away, and when a service owner sends `POST /api/plugins/<pluginId>/check`. The contract leaves that operation out of the plugin's published ones, so every call, job, trigger, tool and `plugin.invoke` that names it is answered `unknown_operation`.

- **It asks a target about one plugin after another,** so a server that is back runs one check at a time, however many plugins it has. An owner's request does not wait for that line. It takes the answer of a check that runs for the same plugin and target already.
- **[`src/runtime/check.mjs`](../src/runtime/check.mjs) runs it on the Controller and on an Agent alike,** in a disposable worker with the memory, message and time limits of any invocation. It gets `{}` and its target. Every host operation it asks for is `denied`, on an Agent without asking the Controller. A check takes no worker that a call could have: all checks of a Controller or an Agent share as many workers as one user has, beside those of the calls.
- **It ends after ten seconds at the latest.** An Agent counts them by its own clock, because the Controller cannot cancel a check. An Agent stops it earlier when it loses its T3 Code server or its connection to the Controller, when an owner revokes the Agent, and when the Agent itself stops. The Controller stops its own when it stops. A plugin that an owner removes, updates or takes off the target does not stop a check that runs: it goes on until its end, and its answer is discarded. The Controller waits no longer than ten seconds for an Agent either, and discards an answer that comes later.
- **An answer belongs to the server and the version that gave it.** After an update, or when an owner lets an Agent run beside another server, nothing of the answer before is shown and the target is asked again. An answer with a character that nobody sees, such as a zero-width space, is unknown: an owner has to see all that they copy.
- **What it found is kept in memory,** and lost when the Controller stops. A check that could not run to its end because the target went away leaves what was known, and runs again when the target is back. An Agent whose connection speaks a protocol before `1.4` is not asked.

## Installation, single pins and upgrades

1. **Stage (`stagePackage`, owner-only):** Strictly static inspection. Fetches or packs the primary package and any locked dependencies, verifies SHA-512 Subresource Integrity (`sha512-...`) digests, extracts safely without symbolic links or path traversal, validates the `package.json` `kiroshi` manifest, `hostApi`/`backendContract` compatibility and package-relative module containment without executing any JavaScript or WebAssembly code, and returns an inspection report. `POST /api/plugins/stage` adds where the package can run and what it exposes there. Staging executes and activates nothing.
2. **Trust and pin (`trustAndPin`, owner-only):** Refuses a version older than the pinned one (`incompatible_upgrade`, naming the pinned version) before anything else is checked or any of its code is loaded. Recomputes runtime transitions against the live pin at commit, requires explicit fresh trust confirmation whenever the backend runtime changes across versions (`javascript` <-> `wasm`), validates plugin dependencies, reverse dependents, dependency graph acyclicity, and compatibility across every assigned target (the Controller, connected Agents, disconnected Agents using their last reported runtime, and never-reported Agents which refuse with `runtime_unknown`), checks the package's `kiroshi.configuration` schema against the latest team base's schema and values (listing every conflict), refuses a version that is not meant for the kind of a target where the plugin runs, naming those targets, and only then validates backend exports inside a disposable worker process before replacing the working pin. On refusal or validation failure, the working pin and working set stay untouched.
3. **Placement:** Trusting a package activates it on no target by itself (`activatedTargets: []`). Adding it in one request places it as well, and so does a policy binding.
4. **Pin a kept version (`pinVersion`, owner-only):** The Controller retains SHA-512 hashed tarballs for trusted versions under `<store>/tarballs/`. An owner can pin a kept version that is not older than the pinned one, without registry access, after verifying stored hashes, dependencies and target compatibility and reconstructing the executable tree cleanly from the verified tarballs.
5. **Removal (`plugin.remove`, owner-only):** Removes the plugin with the policy the Controller manages for it and that policy's bindings. Refuses while an owner's own policy references the plugin (`plugin_in_policy`) or another installed plugin depends on it (`incompatible_upgrade`), naming the affected policies or plugins and preserving the working set.
6. **Registry-free Agent installation (`createAgentPackageStore`):** Agents receive only `AssignedPlugin` records naming SHA-512 hashed `PackageRef` tarballs for plugins assigned to them. Each Agent enforces JavaScript `reachConfirmed` holds (`exposure_unconfirmed`) before cache reuse or validation (leaving WebAssembly usable), compares full package identities (tarball and dependency hashes plus runtime) before reusing cache, fetches tarball bytes from the Controller, verifies every SHA-512 hash before extraction, disables lifecycle scripts, validates backend exports in its own disposable worker host, and deletes cached packages withdrawn or held by a newer revision.
7. **Startup validation (`validateStartup`):** Before activating any plugin at startup, the Controller verifies every installed plugin's retained tarballs, SHA-512 digests, bit-for-bit executable directory tree (including locked dependencies) against the verified tarballs before loading any module, trust records, manifests, host API compatibility, dependency graph acyclicity, and backend exports inside disposable workers, failing closed on tampering or incompatibility. Existing stores keep the startup gate closed until the entire installed set passes `validateStartup()`.

### Adding and updating in one request

`POST /api/plugins/add` and `POST /api/plugins/update` ([`src/extensions/adding.mjs`](../src/extensions/adding.mjs)) each make one change of what trusting, placing, publishing a team base and approving permissions do separately. An update places the plugin anew and publishes a team base only when the request says so, and approves the required permissions that the version adds. The Controller decides with the contract's `addPlugin` or `updatePlugin`, loads the backend in a disposable worker, and decides again on the records as they are then.

The change replaces `plugins.json`, `grants.json`, `configuration.json` and `agents.json`, or those of them that it changes. The Controller first keeps the package's tarballs and writes what each file held to `<state>/controller/adding.json`. Then it writes the files without a pause, the placement last, and only after the last one does the change hold in memory. So a save that fails changes nothing: the Controller puts the files back, answers with an error, and the version that ran runs on. When the disk does not even take that, the files go back before the next such change or at the next start. When the Controller finds `adding.json` at startup, it puts back every file that still holds what the change wrote, before it reads any of them. The placement goes back first, because its history says whether the change was finished, and `adding.json` stays until every file is back. The change's entry in the history keeps the result under the owner's request ID. It answers a repeated request, and tells a change that was finished from one that was not.

Removing a plugin works the same way, with `plugins.json`, `configuration.json` when an owner decided something for the plugin, and `agents.json`. So a plugin is installed with its placement, requirement, locks and owner settings, or all of them are gone.

A plugin with only a browser bundle has a placement like any other, which decides who loads the bundle. No code of it runs on a target, so placing it exposes nothing, an Agent receives no package for it, and only its host API range counts as a runtime requirement.

## Owner trust, user grants and actual OS account access

Owner package trust, layered configuration enablement and user permission grants are three distinct controls:

- **Owner trust** binds a specific `(pluginId, version, integrity, runtime)` release. Only a service owner can trust, pin, upgrade, remove or revoke trust. Owner trust grants no user any runtime permission.
- **Configuration enablement** (`enabled: true` in base or personal layers) controls whether a user wants to use a plugin. Enabling a plugin grants no permission and assigns no target.
- **User permission grants** (`grantUserAccess`, `revokeUserAccess`) record the declared `required` and `optional` access names a user approved for one plugin. Revoking a user's grant takes effect immediately and interrupts their in-flight invocations of that plugin as `interrupted` (`access_revoked`) without revoking owner trust or affecting other users.

### Ambient operating system privileges by target

Grants govern only what a plugin may do through Kiroshi's authorized host operations. Actual operating system privileges depend on the backend runtime and target deployment:

| Deployment target | JavaScript backend ambient access | Standalone WebAssembly backend access |
| --- | --- | --- |
| **Controller alone** | Runs in a disposable worker under the Controller's operating system account and can read anything that account can read, including the Controller store (signing key, user sessions, OIDC config, Controller-held pairings, and all users' plugin state). | Zero imports, bounded 32-bit linear `memory`; acts exclusively through Controller-authorized host operations. |
| **Agent alone** | Runs in a disposable worker under the Agent's operating system account and can read the Agent store (Agent key and every client session paired through that Agent), plus host files, processes and loopback services reachable by that account (and T3 Code server state if both share one OS account). | Zero imports, bounded 32-bit linear `memory`; acts exclusively through Controller-authorized host operations. |
| **Combined mode (Controller + Agent on one account)** | Both role stores are readable by a JavaScript backend running on either target because both roles share one operating system account. | Zero imports, bounded 32-bit linear `memory`; acts exclusively through Controller-authorized host operations. |

When a role change widens the stores a target's operating system account can read, JavaScript backends on that target are held as `unavailable` (`exposure_unconfirmed`) until an owner confirms the wider reach with `reach.confirm`. A list an owner confirms while placing plugins confirms the reach it names as well, unless a JavaScript backend that it leaves out is held on that target. Authorized WebAssembly backends on the same target continue running unaffected.

## Backend contract versions

A backend declares the contract version it needs as `backendContract`, and runs on a Controller or Agent that supports that version or a later minor one.

| Version | Adds |
| --- | --- |
| `1.0` | Operations, jobs and tools, with the `state.*`, `thread.*`, `connection.call` and `plugin.invoke` host operations |
| `1.1` | The `config.read` host operation and `kiroshi.backend.triggers` |
| `1.2` | The `shared.list`, `shared.read`, `shared.write` and `shared.delete` host operations |
| `1.3` | `kiroshi.places` in the manifest of a package with a backend, where the plugin is meant to run |
| `1.4` | The settings of each person and of owners alone in `kiroshi.configuration`, with `owner` in the result of `config.read`, and the plugin's own connections in `kiroshi.connections` |
| `1.5` | `signed`, `personOnly` and `controllerOnly` for a connection in `kiroshi.connections`: whether the Controller states who began each call and signs it, and whose calls the connection serves |
| `1.6` | `kiroshi.uses` in place of `kiroshi.access`, and the `owner` of each value in `state.read` and `state.write`: a thread, the team or a person |

## Backend runtimes

Both JavaScript and standalone WebAssembly backends run inside the shared disposable worker host (`@wyrd-company/kiroshi-service/runtime`), applying the same startup/shutdown sequence (lifeline pipe, inert bootstrap, armed watchdog thread, durable worker journal commit before delivering module code), memory/RSS limits, message byte limits, host-operation count limits, deadlines and concurrency isolation.

### JavaScript backend adapter (`src/runtime/javascript.mjs`)

- Must export synchronous functions `invoke(message)` and `resume(outcome)`. Missing, non-function, `async`, generator and async-generator exports are rejected during validation before activation.
- Each step returns `[tag, payload]` synchronously: `0` for result, `1` for `{ operation, input }` host operation yield, or `2` for `{ code, message }` plugin-qualified error (`<pluginId>/<code>`).
- Returning a `Promise` or thenable (top-level or nested), non-JSON values (`undefined`, `BigInt`, `NaN`, circular references), malformed tuples or oversized replies maps to `invalid_reply`. Thrown exceptions (including during top-level module initialization) map to caller-safe `backend_failed` with raw error messages and stacks withheld.

### Standalone WebAssembly backend adapter (`src/runtime/wasm.mjs`)

- Accepts core WebAssembly v1 binaries with **zero imports** and **no JavaScript wrapper**.
- Must declare and export exactly one non-shared 32-bit linear memory named `memory` with an explicit page maximum not exceeding the host's `maxMemoryBytes` limit.
- Must export `alloc(i32) -> i32`, `invoke(i32, i32) -> i32`, and `resume(i32, i32) -> i32`.
- Message and record layout: the adapter UTF-8 encodes the JSON step message, calls `alloc(byteLength)`, writes the bytes after bounds checking against `memory.buffer.byteLength`, calls `invoke(offset, length)` or `resume(offset, length)`, and reads a 12-byte little-endian record `[tag, payloadOffset, payloadLength]` at the returned address. All buffers are bounds-checked without 32-bit integer wrap-around, copied out of guest memory before any reentry, fatal-UTF-8 decoded, and JSON parsed.
- Traps and memory exhaustion map to caller-safe `backend_failed`; out-of-bounds pointers, invalid UTF-8, broken JSON, invalid tags and schema mismatches map to `invalid_reply`.

## Reproducible synthetic packages and conformance checks

- Synthetic JavaScript package: [`../test/fixtures/synthetic-js-plugin/`](../test/fixtures/synthetic-js-plugin/package.json)
- Synthetic standalone Rust WebAssembly package (compiled with zero imports and 2 MiB max memory): [`../test/fixtures/synthetic-wasm-plugin/`](../test/fixtures/synthetic-wasm-plugin/README.md)

Run the contract checks and focused service tests:

```sh
pnpm --dir packages/service-contract run check
node --test packages/service/test/plugin-packages.test.mjs packages/service/test/js-backend-runtime.test.mjs packages/service/test/wasm-backend-runtime.test.mjs packages/service/test/runtime-conformance.test.mjs
```
