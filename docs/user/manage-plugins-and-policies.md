---
title: Manage plugins, policies, and layered configuration
product: kiroshi
order: 9
---

# Manage plugins, policies, and layered configuration

Service owners add plugins, choose where they run, and publish versioned team base configuration layers through the Controller's `/controller` web UI or its HTTP API.

## Open the Controller's page

Open `/controller` at your Controller's address, such as `http://127.0.0.1:3780/controller`. The page takes you to your identity provider and brings you back signed in, to the address you opened. When you are already signed in there, you press and type nothing. After you sign out, and when the identity provider cannot be reached, the page waits for you to choose **Sign in**.

Each browser tab signs in for itself. It stays signed in for 12 hours, or for [`session-ttl`](cli-and-configuration.md) when you set that to less. In T3 Code Desktop a sign-in lasts `session-ttl` at most, which is 30 days by default.

To sign a person out everywhere, send `POST /api/people/<userId>/sign-out` as a service owner, with a `userId` from `GET /api/people`. The person can sign in again until you remove them at your identity provider.

## 1. Add a plugin

Kiroshi disables all npm lifecycle scripts during staging, packing, Controller installation, and registry-free Agent sync.

1. **Find a published plugin (`GET /api/plugin-catalog`):** lists the npm packages with the keyword `kiroshi-plugin`, with who published each. Add `?query=<words>` to search, or give an exact package name.
2. **Stage the package (`POST /api/plugins/stage`):** send the `source`, `packageName` and `version` of a listed plugin. For a package that is not listed, name a public registry, private registry (with in-memory Bearer auth and redirects refused), or local directory. Kiroshi fetches or packs the package, checks SHA-512 integrity, validates the `kiroshi` manifest, and executes none of its code. The answer's `places` say whether the plugin can run on the Controller and on each approved Agent, and `exposure` says what its code can read there.
3. **Add it (`POST /api/plugins/add`):** trusts and pins the version, runs it in the places you choose, sets who uses it, and approves its required permissions for you, as one change. Before anything changes, Kiroshi checks dependencies and target compatibility and loads the backend once in a disposable worker on the Controller.

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/plugins/add \
  -H "Kiroshi-Api-Version: 1.2" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "add-notes",
    "stagedId": "<staged-id>",
    "places": [{ "kind": "controller" }],
    "use": "on",
    "confirm": [{
      "pluginId": "example.notes",
      "version": "1.0.0",
      "target": { "kind": "controller" },
      "runtime": "javascript",
      "reach": { "kind": "account", "stores": ["controller"] }
    }],
    "expectedRevision": 4,
    "expectedBaseRevision": 1
  }'
```

| Member | What to send |
| --- | --- |
| `requestId` | An ID you choose. Send the same request again when you got no answer: it returns the first result and adds nothing |
| `stagedId` | The staged package's ID. Restarting the Controller drops staged packages |
| `places` | `"everywhere"` for each place it can run, also on Agents you approve later, or a list of `{ "kind": "controller" }` and `{ "kind": "agent", "agentId": "<agent-id>" }` |
| `use` | `"on"` turns it on for everyone until a user turns it off. `"off"` leaves it off until a user turns it on. The team base records your choice |
| `confirm` | The `exposure` of each place you chose, and of each place marked `byPolicy` because one of your own policies runs the plugin there, in the order of `places`. Leave out places without one |
| `expectedRevision`, `expectedBaseRevision` | The `revision` and `baseRevision` of the staging answer |

When an Agent joined or anything else changed what the plugin exposes, Kiroshi refuses with `exposure_unconfirmed` and answers with the list as it is. When only the assignment or the team base changed, it refuses with `revision_conflict`. Stage the package again, and review it. Users who are signed in get the plugin at once, and each of them approves its permissions.

To add a newer version of an installed plugin, stage it and add it the same way. To change where a plugin runs, send `{"change":{"kind":"plugin.place","pluginId":"<plugin-id>","places":"everywhere"}}` to `POST /api/v1/changes`. When the answer is `confirmation_required`, send its `exposure` back as `confirm`. `GET /api/plugins` lists the places of each installed plugin.

A plugin that begins to fit an Agent later, such as after you update its Node.js, waits there as `exposure_unconfirmed` until you confirm it with a `placement.confirm` change.

### Trust a version without running it

**Trust and pin (`POST /api/plugins/trust`)** validates dependencies, target compatibility, and backend exports as adding does, then pins `(pluginId, version, integrity, runtime)`. Switching runtimes (`javascript` ↔ `wasm`) requires explicit fresh confirmation. The plugin runs on zero targets until you place it or a policy binding assigns it.

### Versions Kiroshi refuses

- **An older version than the pinned one,** whichever request brings it (`incompatible_upgrade`, naming the pinned version). None of its code is loaded, and the working version stays.
- **A version that a place it runs on cannot run,** also while that Agent is offline (`incompatible_upgrade`, naming the Agent).
- **A version whose settings schema contradicts the latest team base** (`incompatible_upgrade`): a setting with another type, no `enum` value left in common, limits no value can meet, or a value the team base sets that the version refuses. The answer names the conflict.

## 2. Bind plugins to targets with policies

To split plugins between groups of servers, make your own policies. The policy named `managed-<number>` belongs to a plugin you added: Kiroshi changes it when you choose other places for the plugin, and refuses any other change to it (`managed_policy`).

Use **Policies & Bindings** in `/controller` (or `POST /api/v1/changes`) to collect installed plugins into policies and bind those policies to:

- The Kiroshi Controller (`controller`).
- An individual Kiroshi Agent (`agent`).
- An Agent tag (`tag`), activating once per matching Agent without duplicate runs when direct and tag bindings overlap.
- Everywhere (`everywhere`): the Controller and every approved Agent, now and later, where each plugin is meant to run and can.

The list you confirm names what a plugin's code can read in each place, and confirming it is enough for the plugin to run. When an installation changes later so that code already running there can read more, for example when a Controller also starts to run an Agent, its JavaScript backends wait as `exposure_unconfirmed` until you confirm the wider reach (`reach.confirm`), while zero-import WebAssembly backends keep running. A plugin you add in such a place waits with them.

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

- **Versions only go forward:** there is no way back to an earlier version. When a new version is faulty, turn the plugin off or remove it until its author publishes a fixed one.
- **Removal:** `DELETE /api/plugins/<plugin-id>` removes a plugin from every place it runs. Kiroshi refuses while one of your own policies includes it (`plugin_in_policy`) or another installed plugin depends on it (`incompatible_upgrade`). Change that policy or remove the dependent first.

## Verify the setup

Inspect **Effective Assignment** in `/controller` (or query `GET /api/v1/assignment` and `GET /api/v1/availability`) to confirm each target lists the expected pinned plugin versions and active status.
