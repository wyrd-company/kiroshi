---
title: Manage plugins, policies, and layered configuration
product: kiroshi
order: 9
---

# Manage plugins, policies, and layered configuration

Service owners add plugins, choose where they run, and publish versioned team base configuration layers through the Controller's `/controller` web UI or its HTTP API.

## Open the Controller's page

Open `/controller` at your Controller's address, such as `http://127.0.0.1:3780/controller`. The page takes you to your identity provider and brings you back signed in, to the address you opened. When you are already signed in there, you press and type nothing. The page opens on **Plugins**, the plugins you have installed. **Servers** shows their connections, **People** shows who has signed in, and **Activity** records what owners changed. Policies, bindings and configuration layers are under **Advanced**. After you sign out, and when the identity provider cannot be reached, the page waits for you to choose **Sign in**.

Each browser tab signs in for itself. It stays signed in for 12 hours, or for [`session-ttl`](cli-and-configuration.md) when you set that to less. In T3 Code Desktop a sign-in lasts `session-ttl` at most, which is 30 days by default.

To end someone's sessions, follow [Sign someone out of Kiroshi](sign-people-out.md) or send `POST /api/people/<userId>/sign-out` as a service owner, with a `userId` from `GET /api/people`.

## 1. Add a plugin

![Adding the plugin Issue Links from the list: choosing Add plugin, then View, then Add Issue Links, until it runs on the Controller and one server](assets/controller-add-plugin.gif)

The recording chooses **Add plugin** on an empty start page, **View** beside Issue Links in the list, and **Add Issue Links**. The plugin's page then shows it running on the Kiroshi Controller and on the server studio.

1. On **Plugins**, choose **Add plugin**. The page lists the plugins published on npm, with who published each and which repository it was built from. A plugin that says **Nothing proves where its code comes from** could have been built from anything. Type in the search box to narrow the list, or type the exact name of a package that is not in it.
2. Choose **View** beside a plugin. Kiroshi fetches the package and checks it without running its code.
3. Read **What it can do**: the permissions each user is asked for, and what the plugin's code can read. A plugin with a JavaScript backend can read everything that the account Kiroshi runs under can read, on the Controller's machine, which loads it once to check it, and on each server where it runs. A plugin with a part in T3 Code can do everything there that T3 Code's own window can do. Add it only if you trust its publisher.
4. Choose where it runs. **Everywhere it can run** includes servers you approve later. With **Only where I choose**, a place that cannot run the plugin says why.
5. Choose who uses it. **On for everyone** turns it on for each user until they turn it off. When the plugin runs on servers, T3 Code then also [connects Kiroshi](use-plugins.md#plugins-that-run-on-your-t3-code-servers) to those servers for each of them. **People turn it on** leaves it off until a user turns it on.
6. Choose **Add**. This also approves the plugin's required permissions for you. Every other user approves them in T3 Code, under **Settings → Plugins**.

![The screen that adds a plugin, with where it runs, who uses it, what it can do and what its code can read](assets/controller-add-plugin.png)

When something changed while you were reading, such as a server that joined, nothing is added. The screen shows what the plugin's code can read now, and you choose **Add** again.

### See whether a plugin works and change where it runs

![The start page with three installed plugins, who uses each and whether it works](assets/controller-plugins.png)

**Plugins** shows for each plugin how many people use it and whether it works. Choose a plugin to see each place it runs:

![A plugin's page, with the places it runs and who uses it](assets/controller-plugin.png)

| State | What it means |
| --- | --- |
| Running | The plugin answers there |
| Installing | The server is fetching the plugin |
| Offline | The server's Agent is not connected. It catches up by itself when it is back |
| Not paired yet | Kiroshi has no connection to this T3 Code server for anyone yet. It makes one when somebody who uses the plugin opens T3 Code with this server. [When it stays](manage-agents.md#2-approve-the-agent-on-the-controller), the connection did not succeed |
| T3 Code does not answer | The Agent is connected, and cannot reach the T3 Code server beside it |
| Cannot run here | The place does not meet a requirement of the plugin, which the page names |
| Waiting for you | The plugin's code could read something there that no owner has allowed. Choose **Review**, read what it is, and choose **Run it** |

A plugin waits for you in a place that begins to fit it later, such as after you update that server's Node.js, and on an installation that starts to run a Controller and an Agent together, because the plugin's code can then read what both keep.

**Change where it runs** offers the same choice as adding the plugin. To stop a plugin everywhere and keep it installed, choose **Only where I choose** and clear every place. **Versions** shows the installed version and where its package comes from, and removes the plugin. The repository a version was built from is there when you added that version from the list.

To install a newer version, or a package from a local folder or another registry, open **Advanced** and choose **Plugin packages**. Enter where the package is, choose **Stage & inspect package**, and then **Trust & pin package**. A plugin you install this way for the first time runs nowhere until you choose where on its page.

### Add a plugin through the API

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
| `use` | `"on"` turns it on for everyone until a user turns it off. `"off"` leaves it off until a user turns it on. `"required"`, with `Kiroshi-Api-Version: 1.3`, turns it on for everyone and lets nobody turn it off, and asks each user for the settings that the plugin suggests. The team base records your choice |
| `confirm` | The `exposure` of each place you chose, and of each place marked `byPolicy` because one of your own policies runs the plugin there, in the order of `places`. Leave out places without one |
| `expectedRevision`, `expectedBaseRevision` | The `revision` and `baseRevision` of the staging answer |

When an Agent joined or anything else changed what the plugin exposes, Kiroshi refuses with `exposure_unconfirmed` and answers with the list as it is. When only the assignment or the team base changed, it refuses with `revision_conflict`. Stage the package again, and review it. Users who are signed in get the plugin at once, and each of them approves its permissions.

To add a newer version of an installed plugin, stage it and add it the same way. A plugin that is required already keeps the settings you ask for and whether they come first, when you send `"required"` again and in any request with an API version before `1.3`. With `1.3`, `"on"` and `"off"` lift the requirement. To change where a plugin runs, send `{"change":{"kind":"plugin.place","pluginId":"<plugin-id>","places":"everywhere"}}` to `POST /api/v1/changes`. When the answer is `confirmation_required`, send its `exposure` back as `confirm`. `GET /api/plugins` lists the places of each installed plugin.

A plugin that begins to fit an Agent later waits there as `exposure_unconfirmed` until you confirm it with a `placement.confirm` change.

### Trust a version without running it

**Trust and pin (`POST /api/plugins/trust`)** validates dependencies, target compatibility, and backend exports as adding does, then pins `(pluginId, version, integrity, runtime)`. Switching runtimes (`javascript` ↔ `wasm`) requires explicit fresh confirmation. The plugin runs on zero targets until you place it or a policy binding assigns it.

### Versions Kiroshi refuses

- **An older version than the pinned one,** whichever request brings it (`incompatible_upgrade`, naming the pinned version). None of its code is loaded, and the working version stays.
- **A version that a place it runs on cannot run,** also while that Agent is offline (`incompatible_upgrade`, naming the Agent).
- **A version whose settings schema contradicts the latest team base** (`incompatible_upgrade`): a setting with another type, no `enum` value left in common, limits no value can meet, or a value the team base sets that the version refuses. The answer names the conflict.

## 2. Bind plugins to targets with policies

To split plugins between groups of servers, make your own policies. The policy named `managed-<number>` belongs to a plugin you added: Kiroshi changes it when you choose other places for the plugin, and refuses any other change to it (`managed_policy`).

Open **Advanced** and choose **Policies & Bindings** (or `POST /api/v1/changes`) to collect installed plugins into policies and bind those policies to:

- The Kiroshi Controller (`controller`).
- An individual Kiroshi Agent (`agent`).
- An Agent tag (`tag`), activating once per matching Agent without duplicate runs when direct and tag bindings overlap.
- Everywhere (`everywhere`): the Controller and every approved Agent, now and later, where each plugin is meant to run and can.

The list you confirm names what a plugin's code can read in each place, and confirming it is enough for the plugin to run. When an installation changes later so that code already running there can read more, for example when a Controller also starts to run an Agent, its JavaScript backends wait as `exposure_unconfirmed` until you confirm the wider reach (`reach.confirm`), while zero-import WebAssembly backends keep running. A plugin you add in such a place waits with them.

## 3. Publish team base configuration layers

1. As a service owner, open **Advanced** and choose **Team settings as a file**.
2. Publish a new versioned base layer (`POST /api/configuration/base`). Every declared plugin entry requires an explicit boolean `enabled` field.
3. A new base revision applies to everyone at once, also to users who are signed in. Users change their own settings in **Settings → Plugins** in Desktop, as [Use and configure plugins](use-plugins.md) describes, or keep several sets of settings under **Advanced**, **My layers**. Personal changes (`PUT /api/configuration/personal`) validate and apply immediately.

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

### Require a plugin, lock a setting and set owner settings

Beside `layer` and `schemas`, `POST /api/configuration/base` takes what you decide for each plugin:

```json
{
  "expectedRevision": 7,
  "layer": {
    "id": "base",
    "name": "Team base",
    "plugins": { "example.identity": { "enabled": true, "settings": { "signCommits": true } } }
  },
  "required": { "example.identity": { "settings": ["name"], "first": false } },
  "locked": { "example.identity": ["signCommits"] },
  "owner": { "example.identity": { "project": "KIR" } }
}
```

| Member | What it does |
| --- | --- |
| `required` | Turns the plugin on for everyone, and nobody can turn it off. `settings` names the settings each user has to fill in, from those the plugin marks as each user's own. `first` puts the setup before everything else in T3 Code. With `false`, users are reminded |
| `locked` | Names the settings whose team value holds for everyone |
| `owner` | Sets the plugin's owner settings. Only service owners and the plugin's backend read them |

They apply to everyone at once, also to a user whose own settings conflict with the base. Kiroshi keeps what a user chose, and uses it again when you lift the requirement or the lock. Send each member whole, with every plugin in it. A member that you leave out stays as it was, and `null` clears it. Kiroshi refuses a base that requires, locks or sets something the installed plugin does not have (`invalid_schema`).

`GET /api/plugins/<plugin-id>/people` with `Kiroshi-Api-Version: 1.3` lists each user with what is `missing`: settings by name and permissions, never a value. `unset` also names the settings of their own that you do not require.

### When a base conflicts with a user's settings

If a base update conflicts with a user's personal layers, Kiroshi keeps that user on their last valid revision and reports the exact conflicting layer, plugin, and setting. If a plugin upgrade refuses a value the user saved and no earlier settings of theirs are valid, only that plugin falls back to its team base entry, or turns off, and the user's other plugins keep their settings. Enabling a plugin in configuration grants no permission and assigns no target.

## 4. Replace a faulty version or remove a plugin

- **Versions only go forward:** there is no way back to an earlier version. When a new version is faulty, turn the plugin off or remove it until its author publishes a fixed one.
- **Removal:** choose **Versions** on the plugin's page, then **Remove**. `DELETE /api/plugins/<plugin-id>` removes a plugin from every place it runs. Kiroshi refuses while one of your own policies includes it (`plugin_in_policy`) or another installed plugin depends on it (`incompatible_upgrade`). Change that policy or remove the dependent first. Kiroshi also clears what you required, locked and set as owner settings for the plugin. The team's other values for it stay, and apply when you add it again.

## Verify the setup

Open **Advanced** and choose **Where plugins are assigned** (or query `GET /api/v1/assignment` and `GET /api/v1/availability`) to confirm each target lists the expected pinned plugin versions and active status.
