---
title: Manage plugins from a program
product: kiroshi
order: 10
---

# Manage plugins from a program

Everything that a service owner does on [the Controller's page](manage-plugins-and-policies.md) can also be done over HTTP. Each request needs the session of a service owner and the header `Kiroshi-Api-Version: 1.7`. [Contracts and JSON Schemas](contracts-and-schemas.md) has every route and the shape of each answer.

## Add a plugin

1. **Find a published plugin (`GET /api/plugin-catalog`):** lists the npm packages with the keyword `kiroshi-plugin`, with who published each. Add `?query=<words>` to search, or give an exact package name. It also lists the plugins of the GitHub organizations you added, and `&source=github:<organization>` or `&source=npm` asks one source alone. The full name of a package of one of your organizations goes to GitHub, and to npm only when GitHub has no such package. Each source has a state: `listed`, `unreachable`, or `refused` when GitHub does not accept its token.
2. **Stage the package (`POST /api/plugins/stage`):** send the `source`, `packageName` and `version` of a listed plugin. For a package that is not listed, name a public registry, private registry (with in-memory Bearer auth and redirects refused), or local directory. Kiroshi fetches or packs the package, checks SHA-512 integrity, validates the `kiroshi` manifest, and executes none of its code. The answer's `places` say whether the plugin can run on the Controller and on each approved Agent, and `exposure` says what its code can read there.
3. **Add it (`POST /api/plugins/add`):** trusts and pins the version, runs it in the places you choose, and sets who uses it in one change. Before anything changes, Kiroshi checks dependencies and target compatibility and loads the backend once in a disposable worker on the Controller.

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/plugins/add \
  -H "Kiroshi-Api-Version: 1.7" \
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
| `use` | `"on"` turns it on for everyone until a user turns it off. `"off"` leaves it off until a user turns it on. `"required"` turns it on for everyone and lets nobody turn it off. The team base records your choice |
| `confirm` | The `exposure` of each place you chose, and of each place marked `byPolicy` because one of your own policies runs the plugin there, in the order of `places`. Leave out places without one |
| `expectedRevision`, `expectedBaseRevision` | The `revision` and `baseRevision` of the staging answer |

When an Agent joined or anything else changed what the plugin exposes, Kiroshi refuses with `exposure_unconfirmed` and answers with the list as it is. When only the assignment or the team base changed, it refuses with `revision_conflict`. Stage the package again, and review it. Users who are signed in get the plugin at once.

To install a newer version of a plugin, [update it](#update-a-plugin), which leaves alone who uses it and what you require. Adding it again sets both anew. `"on"` and `"off"` lift a requirement.

To change where a plugin runs, send `{"change":{"kind":"plugin.place","pluginId":"<plugin-id>","places":"everywhere"}}` to `POST /api/v1/changes`. When the answer is `confirmation_required`, send its `exposure` back as `confirm`. `GET /api/plugins` lists the places of each installed plugin.

A plugin that runs everywhere starts by itself on an Agent that it begins to fit later. Where you named the Agent or one of its tags before the plugin fitted there, it waits as `exposure_unconfirmed` until you confirm it with a `placement.confirm` change.

## Update a plugin

`GET /api/plugins` gives a service owner the `update` of each plugin — the newer version that this Kiroshi can install and when it was published, or `null` — and `incompatibleUpdate`, the newer version that requires a newer Kiroshi and when it was published, or `null`. A request that declares an earlier API version gets no `incompatibleUpdate`. On the event WebSocket, a connection that subscribes to the topic `plugins` hears when a plugin is installed, updated or removed. Service owners also hear `update_changed` when either `update` or `incompatibleUpdate` changes.

1. **Stage the version (`POST /api/plugins/stage`):** send `{"pluginId":"<plugin-id>","version":"<version>"}`. Kiroshi fetches it from where the plugin came from and runs none of its code. The answer holds the notes from the package's changelog, the new version’s `plugin.uses` to compare with the installed list, what its code can read, the places it has to leave as `blocked`, and the team settings it does not accept as `conflicts`. Its `offer` holds the `places` and `confirm` to send when you leave everything as Kiroshi suggests, and names each place that the update starts the plugin on.
2. **Install it (`POST /api/plugins/update`):** send the members of the table. The version is trusted and pinned with all its declared uses in one change.

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/plugins/update \
  -H "Kiroshi-Api-Version: 1.7" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{
    "requestId": "update-notes",
    "stagedId": "<staged-id>",
    "confirm": [{
      "pluginId": "example.notes",
      "version": "1.1.0",
      "target": { "kind": "controller" },
      "runtime": "javascript",
      "reach": { "kind": "account", "stores": ["controller"] }
    }],
    "expectedRevision": 7,
    "expectedBaseRevision": 2
  }'
```

| Member | What to send |
| --- | --- |
| `requestId`, `stagedId` | As for adding a plugin. Use a `requestId` for one request only, whether it adds or updates |
| `places` | Where the plugin runs from now on, as for adding a plugin. Needed when the staged version has a `blocked` place. Without it, the plugin runs where it did. No choice gives up a place that lists one of your own `policies`: change that policy first |
| `base` | The team settings to publish with the update: `layer`, and `schemas`, `required`, `locked` and `owner` when they change. Without it, they stay |
| `confirm` | The `exposure` of each of the staged version's `places` where the plugin will run, in their order |
| `expectedRevision`, `expectedBaseRevision` | The `revision` and `baseRevision` of the staging answer |

Kiroshi refuses the update as it refuses adding a plugin, and with `incompatible_upgrade` when the version needs a newer Kiroshi (unknown manifest fields, unsupported `hostApi` or `backendContract`, or well-formed unknown values under a newer `backendContract`), when the version is not newer, when it leaves a place that `places` does not give up (naming each), or when it does not accept the team settings (with the `conflicts`). The installed version keeps running after every refusal.

## Remove a plugin

`DELETE /api/plugins/<plugin-id>` removes a plugin from every place. Kiroshi refuses while one of your own policies includes it (`plugin_in_policy`) or another installed plugin depends on it (`incompatible_upgrade`).

## Versions that Kiroshi refuses

- **A version that needs a newer Kiroshi** (`incompatible_upgrade`, naming the plugin): a manifest whose only incompatibility is unknown fields, an unsupported `hostApi` or `backendContract`, or well-formed unknown values under a newer `backendContract`. None of its code is loaded, and the installed version keeps working; update Kiroshi first.
- **An older version than the pinned one,** whichever request brings it (`incompatible_upgrade`, naming the pinned version). None of its code is loaded, and the working version stays.
- **A version from somewhere else than the installed plugin** (`incompatible_upgrade`, naming both places). A package on npm and one with the same name in a GitHub organization, in another registry or in a folder are different plugins to Kiroshi, because different people can own them. To change where a plugin comes from, [remove it](#remove-a-plugin) and add it again. Then set again what you required of people, what you locked, the owner settings, and where it runs. What people set and saved comes back.
- **A version that a place it runs on cannot run,** also while that Agent is offline (`incompatible_upgrade`, naming the Agent).
- **A version that is not meant for a place it runs on,** such as one for the Controller alone while the plugin also runs on servers (`incompatible_upgrade`, naming each Agent). Choose where the plugin runs first, or update it on its page, which asks you.
- **A version whose settings schema contradicts the latest team base** (`incompatible_upgrade`): a setting with another type, no `enum` value left in common, limits no value can meet, or a value the team base sets that the version refuses. The answer names the conflict.

## Trust a version without running it

**Trust and pin (`POST /api/plugins/trust`)** validates dependencies, target compatibility, and backend exports as adding does, then pins `(pluginId, version, integrity, runtime)`. Switching runtimes (`javascript` ↔ `wasm`) requires explicit fresh confirmation. The plugin runs on zero targets until you place it or a policy binding assigns it.

## Read what is left to do on a server

For a plugin that says what it needs on a server, `GET /api/plugins` gives a service owner `checks`: the `target` and the `result` of each place where the plugin is active. The `state` of a `result` is one of these:

| State | What it means |
| --- | --- |
| `ready` | Nothing is left to do there |
| `action-needed` | One step is left, with a `title`, a `text` and the `command` that a person runs there |
| `unknown` | Kiroshi does not know. The `reason` is `not_checked` before the first answer, `failed`, `timeout` after 10 seconds, `invalid_answer`, or `agent_protocol` when the Agent is of a Kiroshi that has no checks |

`POST /api/plugins/<plugin-id>/check` checks one place again and answers with its `target` and `result`:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/plugins/example.notes/check \
  -H "Kiroshi-Api-Version: 1.7" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{ "target": { "kind": "agent", "agentId": "<agent-id>", "environmentId": "<environment-id>" } }'
```

For the Controller itself, send `{ "kind": "controller" }` as the target. Kiroshi refuses with `unavailable` and the reason when the plugin is not active there, and with `unknown_operation` when the plugin declares no check. On the event WebSocket, service owners who subscribe to `plugins` hear `check_changed` when a place has another result than before.

## Manage GitHub organizations

No answer holds a token.

| Request | What it does |
| --- | --- |
| `GET /api/plugin-sources` | Lists the sources, how each token is kept, and where the next one goes (`keepsTokens`) |
| `POST /api/plugin-sources` | Adds an organization with `{"organization":"<name>","token":{"value":"<token>"}}`. For a token that OpenBao holds, send `{"path":"<path>","key":"<key>"}` as the `token`, with a `mount` when it is another than Kiroshi's |
| `PUT /api/plugin-sources/<organization>` | Gives it another token, as `{"token":{"value":"<token>"}}` |
| `DELETE /api/plugin-sources/<organization>` | Removes it and the token that Kiroshi wrote |

Kiroshi refuses with `source_refused` when GitHub knows no such organization or the token cannot read its packages, with `source_exists` or `unknown_source` when the organization is among the sources already or is none of them, and with the [reasons for a secret](keep-secrets-in-openbao.md#when-kiroshi-refuses-a-credential) when it cannot keep or read the token. When GitHub does not answer, the reason is `source_unreachable`. Nothing changes in each case, and the token in use stays.

## Change where plugins run with policies

Through `POST /api/v1/changes`, you can group plugins in a policy and bind the policy to any of these places. Kiroshi keeps the plugin’s own choices in a separate `managed-<number>` policy that only changes with those choices (`managed_policy`).

- The Kiroshi Controller (`controller`).
- An individual Kiroshi Agent (`agent`).
- An Agent tag (`tag`), activating once per matching Agent without duplicate runs when direct and tag bindings overlap.
- Everywhere (`everywhere`): the Controller and every approved Agent, now and later, where each plugin is meant to run and can.

The list you confirm names what a plugin's code can read in each place, and confirming it is enough for the plugin to run. When an installation changes later so that code already running there can read more, for example when a Controller also starts to run an Agent, its JavaScript backends wait as `exposure_unconfirmed` until you confirm the wider reach (`reach.confirm`), while zero-import WebAssembly backends keep running. A plugin you add in such a place waits with them.

## Publish the team's settings

Beside `layer` and `schemas`, `POST /api/configuration/base` takes what you decide for each plugin:

```json
{
  "expectedRevision": 7,
  "layer": {
    "id": "base",
    "name": "Team base",
    "plugins": { "example.identity": { "enabled": true, "settings": { "signCommits": true } } }
  },
  "required": { "example.identity": { "settings": [], "first": true } },
  "locked": { "example.identity": ["signCommits"] },
  "owner": { "example.identity": { "project": "KIR" } }
}
```

| Member | What it does |
| --- | --- |
| `required` | Turns the plugin on for everyone. Send `settings: []` and `first: true` for each required plugin. |
| `locked` | Names the settings whose team value holds for everyone |
| `owner` | Sets the plugin's owner settings. Only service owners and the plugin's backend read them |

These choices apply to everyone at once, also to a user whose own settings conflict with the base. Kiroshi keeps what a user chose, and uses it again when you lift the requirement or the lock. Send each member whole, with every plugin in it. A member that you leave out stays as it was, and `null` clears it. Kiroshi refuses a base that requires, locks or sets something the installed plugin does not have (`invalid_schema`).

`GET /api/plugins/<plugin-id>/people` reports each person's readiness in `finished`. The lists in `missing` and `unset` are empty.

### Set stricter limits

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

### When the team's settings conflict with a person's

If a base update conflicts with a user's personal layers, Kiroshi keeps that user on their last valid revision and reports the exact conflicting layer, plugin, and setting. If a plugin upgrade refuses a value the user saved and no earlier settings of theirs are valid, only that plugin falls back to its team base entry, or turns off, and the user's other plugins keep their settings. Enabling a plugin in configuration assigns no target.

## Check the result

`GET /api/v1/assignment` and `GET /api/v1/availability` give the version and the status in each place.
