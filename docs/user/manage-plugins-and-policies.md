---
title: Manage plugins, policies, and layered configuration
product: kiroshi
order: 8
---

# Manage plugins, policies, and layered configuration

Service owners install, trust, and bind plugin packages and publish versioned team base configuration layers through the Controller's `/controller` web UI or its HTTP API.

## 1. Stage, trust, and pin a plugin package

Kiroshi disables all npm lifecycle scripts during staging, packing, Controller installation, and registry-free Agent sync.

1. **Stage statically (`POST /api/plugins/stage`):** fetches or packs the package from a public registry, private registry (with in-memory Bearer auth and redirects refused), or local directory, checks SHA-512 integrity, validates the `kiroshi` manifest, and lists any detected lifecycle scripts without executing any code.
2. **Trust and pin (`POST /api/plugins/trust`):** validates dependencies, target compatibility, and backend exports inside a disposable worker, then pins `(pluginId, version, integrity, runtime)`. Switching runtimes (`javascript` ↔ `wasm`) requires explicit fresh confirmation.

Installing and trusting a plugin activates it on zero targets until a policy binding assigns it.

## 2. Bind plugins to targets with policies

Use **Policies & Bindings** in `/controller` (or `POST /api/v1/changes`) to collect installed plugins into policies and bind those policies to:

- The Kiroshi Controller (`controller`).
- An individual Kiroshi Agent (`agent`).
- An Agent tag (`tag`), activating once per matching Agent without duplicate runs when direct and tag bindings overlap.

When a binding targets a host whose ambient operating system reach widened, JavaScript backends wait in `exposure_unconfirmed` until an owner explicitly confirms reach (`reach.confirm`), while zero-import WebAssembly backends keep running.

## 3. Publish team base configuration layers

1. Open `/controller`, sign in with your owner OpenID Connect account, and navigate to **Team Base**.
2. Publish a new versioned base layer (`POST /api/configuration/base`). Every declared plugin entry requires an explicit boolean `enabled` field.
3. Users receive new base revisions on their next sign-in and manage their own **Personal Layers** (`PUT /api/configuration/personal`), which validate and apply immediately.

If a base update conflicts with a user's personal layers at sign-in, Kiroshi rolls back to the last valid revision and reports the exact conflicting layer, plugin, and setting. Enabling a plugin in configuration grants no permission and assigns no target.

## 4. Roll back or remove a plugin

- **Offline rollback:** previously trusted SHA-512 tarballs stay retained on the Controller so owners can re-pin an earlier version without registry access.
- **Safe removal:** Kiroshi refuses to remove a plugin still referenced by any policy (`plugin_in_policy`) or depended on by another installed plugin (`incompatible_upgrade`). Remove those bindings or dependents first.

## Verify the setup

Inspect **Effective Assignment** in `/controller` (or query `GET /api/v1/assignment` and `GET /api/v1/availability`) to confirm each target lists the expected pinned plugin versions and active status.
