---
title: Manage plugins, policies, and layered configuration
product: kiroshi
order: 9
---

# Manage plugins, policies, and layered configuration

Service owners install, trust, and bind plugin packages and publish versioned team base configuration layers through the Controller's `/controller` web UI or its HTTP API.

## Open the Controller's page

Open `/controller` at your Controller's address, such as `http://127.0.0.1:3780/controller`. The page takes you to your identity provider and brings you back signed in, to the address you opened. When you are already signed in there, you press and type nothing. After you sign out, and when the identity provider cannot be reached, the page waits for you to choose **Sign in**.

Each browser tab signs in for itself. It stays signed in for 12 hours, or for [`session-ttl`](cli-and-configuration.md) when you set that to less. In T3 Code Desktop a sign-in lasts `session-ttl` at most, which is 30 days by default.

To sign a person out everywhere, send `POST /api/people/<userId>/sign-out` as a service owner, with a `userId` from `GET /api/people`. The person can sign in again until you remove them at your identity provider.

## 1. Stage, trust, and pin a plugin package

Kiroshi disables all npm lifecycle scripts during staging, packing, Controller installation, and registry-free Agent sync.

1. **Stage statically (`POST /api/plugins/stage`):** fetches or packs the package from a public registry, private registry (with in-memory Bearer auth and redirects refused), or local directory, checks SHA-512 integrity, validates the `kiroshi` manifest, and lists any detected lifecycle scripts without executing any code.
2. **Trust and pin (`POST /api/plugins/trust`):** validates dependencies, target compatibility, and backend exports inside a disposable worker, then pins `(pluginId, version, integrity, runtime)`. Switching runtimes (`javascript` ↔ `wasm`) requires explicit fresh confirmation.

Installing and trusting a plugin activates it on zero targets until a policy binding assigns it.

Kiroshi refuses to trust or pin a version (`incompatible_upgrade`) whose settings schema contradicts the latest team base: a setting with another type, no `enum` value left in common, limits no value can meet, or a value the team base sets that the version refuses. The answer lists each conflict and the working version stays pinned.

## 2. Bind plugins to targets with policies

Use **Policies & Bindings** in `/controller` (or `POST /api/v1/changes`) to collect installed plugins into policies and bind those policies to:

- The Kiroshi Controller (`controller`).
- An individual Kiroshi Agent (`agent`).
- An Agent tag (`tag`), activating once per matching Agent without duplicate runs when direct and tag bindings overlap.

When a binding targets a host whose ambient operating system reach widened, JavaScript backends wait in `exposure_unconfirmed` until an owner explicitly confirms reach (`reach.confirm`), while zero-import WebAssembly backends keep running.

## 3. Publish team base configuration layers

1. Open `/controller` as a service owner and select **Team Base**.
2. Publish a new versioned base layer (`POST /api/configuration/base`). Every declared plugin entry requires an explicit boolean `enabled` field.
3. A new base revision applies to everyone at once, also to users who are signed in. Users change their own settings in **Settings → Plugins** in Desktop, as [Use and configure plugins](use-plugins.md) describes, or manage several **Personal Layers** in `/controller`. Personal changes (`PUT /api/configuration/personal`) validate and apply immediately.

### Set team limits on a plugin's settings

A plugin's package declares its settings and their limits. In the base's `schemas`, you can make them stricter for your team:

```json
{
  "example.identity": {
    "settings": {
      "cacheMinutes": { "type": "integer", "maximum": 60 }
    }
  }
}
```

You can raise a minimum, lower a maximum, keep some of an `enum`'s values, add `constraints`, or describe settings the package does not declare. Repeat the setting's `type`. Kiroshi refuses a base that changes a type or loosens a limit (`invalid_schema`). Users see the combined limits in **Settings → Plugins**.

If a base update conflicts with a user's personal layers, Kiroshi keeps that user on their last valid revision and reports the exact conflicting layer, plugin, and setting. If a plugin upgrade refuses a value the user saved and no earlier settings of theirs are valid, only that plugin falls back to its team base entry, or turns off, and the user's other plugins keep their settings. Enabling a plugin in configuration grants no permission and assigns no target.

## 4. Replace a faulty version or remove a plugin

- **Versions only go forward:** Kiroshi refuses to trust or pin a version older than the pinned one (`incompatible_upgrade`, naming the pinned version). When a new version is faulty, turn the plugin off or remove it until its author publishes a fixed one.
- **Safe removal:** Kiroshi refuses to remove a plugin still referenced by any policy (`plugin_in_policy`) or depended on by another installed plugin (`incompatible_upgrade`). Remove those bindings or dependents first.

## Verify the setup

Inspect **Effective Assignment** in `/controller` (or query `GET /api/v1/assignment` and `GET /api/v1/availability`) to confirm each target lists the expected pinned plugin versions and active status.
