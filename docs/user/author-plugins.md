---
title: Author a Kiroshi plugin
product: kiroshi
order: 10
---

# Author a Kiroshi plugin

A Kiroshi plugin is a standard npm-format package carrying a `kiroshi` manifest in `package.json` with a backend entry point (`javascript` or standalone zero-import `wasm`), a self-contained ES module frontend bundle, or both.

## 1. Declare the `package.json` manifest

Declare `kiroshi.pluginId`, `hostApi`, `uses`, `backend`, and optional `frontend.module`. To give users settings, add `configuration`, as [Add settings to a plugin](plugin-settings.md) describes:

```json
{
  "name": "@example/notes",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.notes",
    "hostApi": "^1.0.0",
    "uses": ["state.read", "state.write"],
    "frontend": {
      "module": "frontend.mjs"
    },
    "backend": {
      "runtime": "javascript",
      "module": "backend.mjs",
      "backendContract": "1.6",
      "operations": [
        {
          "name": "example.notes/v1/read",
          "input": { "type": "object", "required": ["key"], "properties": { "key": { "type": "string" } } },
          "result": { "type": "object", "required": ["value"], "properties": { "value": { "type": "string" } } },
          "access": ["state.read"],
          "thread": "none"
        }
      ]
    }
  }
}
```

List each host capability once in `uses`. Each operation’s `access` must be a subset. Kiroshi refuses undeclared host operations, including from jobs, triggers and nested calls. A service owner accepts the list when adding or updating your package. A frontend-only package needs no backend contract. A backend with `uses` needs contract `1.6`. Include `agent.tools` in `uses` for a plugin that [exports tools for coding agents](agent-tools.md#offer-a-tool). The owner sees **Gives agents tools**. An optional `kiroshi.icon` is a standalone SVG image of up to 8192 UTF-8 bytes. It keeps its colors. Do not combine `uses` with the legacy operation field `tool` or the old top-level `access`.

For a 0.6 package Kiroshi combines `access.required` and `access.optional`. A name must appear only once. JSON Schema checks overlap between the lists for built-in names. It cannot compare arbitrary strings across arrays, so the Controller checks custom and scoped names too. A backend declaring `config.read` or a trigger needs at least contract `1.1`. A frontend alone can declare `config.read` without a backend.

To react automatically when a new thread is created on a T3 Code server that Kiroshi is connected to (for example, to prepare something for the thread on that server's Agent), declare `backend.triggers` under `backendContract` `1.1`:

```json
"triggers": [
  {
    "name": "on-new-thread",
    "event": "thread.created",
    "operation": "example.notes/v1/on-thread",
    "target": "thread-server"
  }
]
```

A trigger runs at most once for each new thread, however many people use the server. When the server's Agent is away for a moment, the trigger waits for it for up to ten minutes. One that was interrupted does not run again, so do not count on it alone for something a thread cannot do without. It gets `{ event: "thread.created", thread: { environmentId, threadId } }` as the operation's `input`.

### Know whose call it is

A call belongs to its thread, or to your team when there is no thread. A person stands behind it only when they began it:

| What began the call | Whose it is | Is there a person? |
| --- | --- | --- |
| Your page or widget, or another program with a person's Kiroshi session | The thread it names, and otherwise the team | Yes |
| A new thread, through a trigger | The thread | No |
| A job with `"scope": "shared"` | The team | No |
| A job with `"scope": "user"` | The person who turned the job on | Yes |

A call without a person runs wherever a service owner runs your plugin, also when nobody turned the plugin on for themselves. It has no person's settings, data or secrets: `config.read` returns the team's settings, and asking for a person's data or their sign-in is answered with the error `denied`. The person who opened a thread is not told to your plugin, so do not look for them. It can use `thread.read` and `thread.command` in its own thread, through the Agent beside the thread's server. They answer `unavailable` while that server has no Agent or the Agent has no session of its own there, as when it [cannot reach T3 Code locally](agent-tools.md#on-the-server).

### Say where your plugin runs

An owner who adds your plugin can run it everywhere it can run, which keeps to the kinds of place it is meant for. Kiroshi works those out from your manifest:

| Your plugin | Where it is meant to run |
| --- | --- |
| Its backend requires `server-host` | On servers, through their Agents |
| Its backend exports tools and has no operations | On servers, through their Agents |
| Its backend has operations and exports tools, or a job or trigger addresses a server | On the Controller and on servers |
| Any other, also with only a frontend bundle | On the Controller |

When that does not fit, declare it as `"places": ["controller"]`, `["server"]` or `["controller", "server"]` beside `pluginId`. A package with a backend then needs `backendContract` `1.3`, and cannot run on a Controller or Agent that does not support it.

A plugin with only a frontend bundle runs no code in these places. They decide who gets the bundle: users who can use at least one of them.

## 2. Implement a backend

Declare the backend contract version you write against. Version `1.1` adds the `config.read` host operation and `backend.triggers` to `1.0`, version `1.2` adds [shared data](#share-data-between-users), version `1.3` lets a package with a backend [say where it is meant to run](#say-where-your-plugin-runs), version `1.4` adds [settings of each user and of service owners alone](plugin-settings.md#ask-each-user-or-only-service-owners), [connections of your plugin's own](#keep-secrets-out-of-settings-and-stored-data) and [a check of what is left to do on a host](#say-what-is-left-to-do-on-a-host), version `1.5` adds [signed calls](signed-calls.md), and version `1.6` lets your plugin [keep data for a thread and for the team](#keep-data-for-a-thread-the-team-or-a-person). A package must declare a version that has everything it uses.

Both runtimes execute inside disposable worker processes under strict memory, message, host-operation, and deadline ceilings (see [Runtime error reference](runtime-errors.md)).

### JavaScript backend

Export synchronous functions `invoke(message)` and `resume(outcome)` (never `async` or generator functions). `message` carries `{ operation, input, target, thread? }`, where `target` is `{ kind: "controller" }` or `{ kind: "agent", agentId, environmentId, label? }` and `thread` is the verified `{ environmentId, threadId }` context when present. Return one `[tag, payload]` tuple per step:

- `[0, result]` — return the final JSON result matching the operation's `result` schema.
- `[1, { operation, input }]` — yield to a Controller-authorized host operation (`config.read`, `account.read`, `state.read`, `state.write`, `shared.list`, `shared.read`, `shared.write`, `shared.delete`, `thread.read`, `thread.command`, `connection.call`, or nested `plugin.invoke`); the host calls `resume(outcome)` with `{ result }` or `{ error }`.
- `[2, { code, message }]` — return a caller-safe plugin error whose `code` starts with `<pluginId>/`.

### Standalone WebAssembly backend

Compile a core WebAssembly v1 binary with **zero imports** and **no JavaScript wrapper**:

- Export one non-shared 32-bit linear memory named `memory` with an explicit page maximum within `maxMemoryBytes` (default `64 MiB`).
- Export `alloc(i32) -> i32`, `invoke(i32, i32) -> i32`, and `resume(i32, i32) -> i32`.
- Return a pointer to a 12-byte little-endian record `[tag, payloadOffset, payloadLength]` pointing to UTF-8 JSON inside `memory`.

### Keep data for a thread, the team or a person

With `backendContract` `1.6`, `state.read` and `state.write` say in `owner` whose each value is. Go down this list and take the first that fits:

| `owner` | Whose it is | Who gets the same value | Refused as `denied` |
| --- | --- | --- | --- |
| `thread` | What was made in a thread or belongs to it, such as its links | Everyone who has the thread open, and what runs for the thread without a person | When the call names no thread |
| `team` | What your plugin knows that is not about one thread | Everyone, in and out of threads | Never |
| `person` | How a person's own window looks, or what is theirs by nature, such as their name | That person alone | When no person began the call |

| Operation | Input | Result |
| --- | --- | --- |
| `state.read` | `{ owner, key }` | `{ key, exists, revision, value }`, with a `revision` and a `value` of `null` when there is none |
| `state.write` | `{ owner, key, value, expectedRevision? }` | `{ key, written: true, revision }` or `{ written: false, current }` |

Kiroshi finds the thread and the person from the call. Your plugin cannot name another one. A key holds up to 128 characters and a value up to 64 KB of JSON.

A manifest for `1.6` lists what it uses in `uses`, in place of `access`:

```json
"uses": ["state.read", "state.write"],
"backend": {
  "runtime": "javascript",
  "module": "backend.mjs",
  "backendContract": "1.6",
  "operations": [
    {
      "name": "example.links/v1/add",
      "input": { "type": "object", "required": ["link"], "properties": { "link": { "type": "string" } } },
      "result": { "type": "object" },
      "access": ["state.read", "state.write"],
      "thread": "required"
    }
  ]
}
```

This backend adds a link to those of a thread, for everyone in it:

```js
let link;
const save = ({ revision, value }) => [1, { operation: "state.write", input: { owner: "thread", key: "links", value: [...(value ?? []), link], expectedRevision: revision } }];

export function invoke({ input }) {
  link = input.link;
  return [1, { operation: "state.read", input: { owner: "thread", key: "links" } }];
}

export function resume({ result, error }) {
  if (error) return [2, { code: "example.links/not-saved", message: "The link could not be saved." }];
  if (result.written) return [0, {}];
  // What was read, or what somebody else saved meanwhile.
  return save(result.written === false ? result.current : result);
}
```

People and agents write in a thread at the same time. **Pass the `revision` you read as `expectedRevision`,** which is `null` for a value that must not exist yet. When somebody wrote in between, nothing is saved and `current` holds the value as it is now, as `state.read` gives it. Without `expectedRevision` the write replaces whatever is there, and nobody learns what was lost, so leave it out only for a value that you do not work out from the one before.

Before `1.6` there is no `owner`, and every value is the person's. A package that moves to `1.6` finds those values under `"owner": "person"`. Kiroshi moves none of them, so decide which ones belong to a thread or the team, and write them there in a call of the person who has them.

### Know which account a person signs in with

`account.read` takes an empty object and answers `{ email }`: the address that the sign-in provider gives for the person who began the call. Use it when an owner names people in your plugin's settings and you have to find out who is who. An address that somebody types into a setting proves nothing. Declare `account.read` in `uses`, with `backendContract` `1.6`.

- `email` is `null` when nobody can tell from it who the person is: the provider gives none in the ID token or has not verified it, or somebody else signs in with the same address. So it is while the person has no sign-in that still counts, which can happen in a job of theirs. It is `null` too for a person who has not signed in since the Controller was updated to 0.7.0. Ask them to sign out and in once.
- A provider that leaves out `email_verified` is believed. Microsoft Entra ID leaves it out, also for addresses that people can change, while Keycloak, Google, Okta and Auth0 send it.
- It is about that person alone. There is no way to ask for somebody else's, and a call without a person is answered with the error `denied`.
- It is the address of the latest sign-in, so it can change. Compare it without regard to upper and lower case.

Kiroshi shows an owner that your plugin sees it before they add the plugin.

### Share data between users

The `shared.*` operations keep entries for the team that every user of your plugin on the same Controller can list, read, change and delete, each with a revision, so that nobody overwrites a change they have not seen. They work the same on the Controller and on an Agent.

Request `shared.read` to list and read, and `shared.write` to write and delete, and declare a backend with `backendContract` `1.2`. A package without a backend cannot request them. Declare them separately from `state.read` and `state.write` so the owner can see that your plugin shares data.

| Operation | Input | Result |
| --- | --- | --- |
| `shared.list` | `{ prefix?, after? }` | `{ entries, next }` |
| `shared.read` | `{ key }` | `{ entry }`, with `null` when there is none |
| `shared.write` | `{ key, value, expectedRevision }` | `{ written: true, entry }` or `{ written: false, current }` |
| `shared.delete` | `{ key, expectedRevision }` | `{ deleted: true }` or `{ deleted: false, current }` |

An entry is `{ key, value, revision, updatedAt, updatedBy }`. Kiroshi records who made the change, and gives your plugin that person's name as `updatedBy: { name }`, or a `name` of `null` when their sign-in provider gives none or no person began the call. Kiroshi never puts a username or email address there, so show something like “Someone” instead.

- **Pass the revision you last read as `expectedRevision`,** or `null` to create a key that must not exist yet. When someone else changed the entry first, nothing is saved and `current` holds the entry as it is, or `null` when it was deleted. Show it to the user instead of trying again with the new revision.
- **Give each thing its own key,** such as `prompt/<id>`. Changes to different keys never conflict.
- **`shared.list` returns entries in key order, a page at a time.** While `next` is not `null`, pass it as `after` to get the next page.
- **A delete is final.** Kiroshi keeps no earlier versions. To offer an undo, keep the value and write it again.
- **Open windows hear of each change** and can [read again](#show-changes-at-once).

A key holds up to 128 characters, a value up to 64 KB of JSON, and all of a plugin's shared entries up to 4 MB. A write past a limit fails with `invalid_input`.

This backend saves an entry and returns what the host answered:

```js
export function invoke({ input }) {
  const { id, text, revision } = input;
  return [1, { operation: "shared.write", input: { key: `prompt/${id}`, value: { text }, expectedRevision: revision } }];
}

export function resume(outcome) {
  if (outcome.error) return [2, { code: "example.prompts/not-saved", message: "The prompt could not be saved." }];
  return [0, outcome.result];
}
```

### Show changes at once

Several people and an agent can change the same data. With frontend contract `1.4`, a view hears of it and reads again, without asking every few seconds:

```js
async mount({ element, scope, signal, host }) {
  const target = { kind: "controller" };
  const { thread } = scope;
  let latest = 0;
  const show = async () => {
    const asked = ++latest;
    const { result } = await host.callOperation("example.links/v1/list", { target, thread, input: {}, signal });
    if (asked === latest) element.textContent = result.links.join(", ");
  };
  host.onDataChange?.({ owner: "thread", thread }, () => show().catch(() => {}));
  await show();
}
```

The listener gets no data. It runs when anybody wrote your plugin's data of that owner: a person, an agent, a job or a trigger, in any window, and you too. After your own write you do not have to read. It also runs when the window was offline for a while, because something may have changed meanwhile. A window hears only of what its person may read.

| First argument | When it runs |
| --- | --- |
| `{ owner: "thread", thread }` | That thread's data was written. |
| `{ owner: "thread" }` | Any thread's data was written, for a page or a field about many threads. |
| `{ owner: "team" }` | The team's data was written, also with `shared.write` or `shared.delete`. |
| `{ owner: "person" }` | The person's own data was written. |

Every open window reads at the same moment. Your plugin runs four calls at once and 32 more can wait, so with many windows some reads would be refused. List the operations that only read and answer everyone the same, with backend contract `1.6`:

```json
"backend": {
  "sharedReads": ["example.links/v1/list"]
}
```

Kiroshi then runs `list` once for everybody who asks for the same thread with the same input at the same time. It still checks each person. Calls by agents, triggers, jobs and other plugins run on their own as before.

- **Such a run only reads.** It can use `config.read` for the team's settings, `state.read` with the owner `thread` or `team`, `shared.list`, `shared.read` and `thread.read`. Kiroshi refuses everything else as `denied`, also `connection.call` and `plugin.invoke`, because it cannot tell whether they only read.
- **It has no person.** An operation that answers each person differently does not belong in the list.
- **Nobody gets an answer older than their question,** as long as you read through Kiroshi. What your code reads by itself, such as a file, can be as old as the start of the run.

### Read a thread and act in it

`thread.read` returns the thread that the user runs your plugin in. `thread.command` sends one of T3 Code's thread commands to it, as `{ command, args }`. Both work through the connection of the user who began the call to that T3 Code server, or through the Agent's own when no person did. Each has T3 Code's permissions to read projects and threads and to act in them, and no others.

A long thread with all its messages is larger than the 256 KB that your backend can receive, and the call then ends with an error. With `backendContract` `1.6`, ask with `only` when you do not need the messages:

```js
export const invoke = () => [1, { operation: "thread.read", input: { only: "thread" } }];
export const resume = ({ result, error }) =>
  error ? [2, { code: "example.links/not-read", message: "The thread could not be read." }] : [0, { parent: result.thread.lineage.parentThreadId }];
```

The answer is `{ thread }`: T3 Code's record of the thread, such as its `title`, `projectId`, `branch` and `lineage`, without messages, runs and items.

T3 Code refuses two things that need more, because they change the server for everyone who uses it:

- a message that is exactly `/logout`, which signs the server's account at the provider out
- an answer to an approval that T3 Code would remember for the whole project

Your backend then gets `{ error: { code: "backend_failed", message } }`. The user's connection stays, and other commands go on working.

### Keep secrets out of settings and stored data

Settings, `state.*` and `shared.*` are for data that is not secret. The Controller stores the values as they are, and shows settings in a form and gives them to your code as plain JSON. Never ask for a password, a token or a private key in a setting, and never save one with `state.write` or `shared.write`. Names, email addresses and SSH public keys are not secret.

When your backend calls a service that needs a credential, declare the service in `kiroshi.connections` of your `package.json` and call it with `connection.call`:

```json
"connections": [{ "name": "issues", "title": "Issue tracker", "actions": ["list"], "credential": true }]
```

The connection's full name is your plugin's ID, a dot and this name, such as `example.tracker.issues`. Ask for the access `connection.call:example.tracker.issues`, and name the connection the same way in the call. A service owner [enters the service's address and credential](manage-plugins-and-policies.md#connect-a-plugin-to-a-service) on your plugin's page, and only your plugin can use them. The page shows the connection's `title`. Kiroshi adds the credential to the request and does not give it to your plugin. A call answers `denied` until there is an address, and `backend_failed` when Kiroshi cannot read the credential. Declaring connections needs `backendContract` 1.4.

When the service keeps some actions for people, have Kiroshi state in each call whether a person began it, and sign the call. [Check who began a call to your service](signed-calls.md) shows both sides.

### Say what is left to do on a host

Some plugins need something on a server that Kiroshi cannot do, such as a program that has to be installed there. Give your backend an operation that looks for it, and name that operation as `check`:

```json
"backend": {
  "runtime": "javascript",
  "module": "backend.mjs",
  "backendContract": "1.4",
  "operations": [
    { "name": "example.notes/v1/left-to-do", "input": { "type": "object" }, "result": { "type": "object" }, "access": [], "thread": "none" }
  ],
  "check": "example.notes/v1/left-to-do"
}
```

The operation answers `{ state: "ready" }` when nothing is left, or one step with `state: "action-needed"`:

```js
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const isInstalled = (program) => (process.env.PATH ?? "").split(delimiter).some((folder) => existsSync(join(folder, program)));

function leftToDo(target) {
  if (target.kind === "controller" || isInstalled("notes-helper")) return { state: "ready" };
  return {
    state: "action-needed",
    title: "Install the notes helper",
    text: "Notes opens your files through a small helper program.",
    command: "npm install --global @example/notes-helper",
  };
}

export const invoke = ({ target }) => [0, leftToDo(target)];
export const resume = (outcome) => [0, outcome];
```

A service owner sees the step on [your plugin's page](manage-plugins-and-policies.md#do-what-a-plugin-needs-on-a-server), beside the server it is about, and runs the command there. Kiroshi never runs it.

- **`title` has up to 100 characters, `text` and `command` up to 1,000 each.** All three are required and shown as plain text. A line break and a tab in the `command` are kept. Any other character that people cannot see, such as a zero-width or a no-break space or the invisible part of some emoji, spoils the answer: owners have to see all that they copy. With any other answer, the page says that Kiroshi does not understand it.
- **Answer one step at a time.** When there are several, answer the first one that is left. The owner has the server checked again after it, and sees the next.
- **Kiroshi alone runs the check,** once your plugin runs in a place, again when the server or its Agent was away, and when an owner asks. A call, a job, a trigger or another plugin cannot name the operation, and it cannot have a `tool`.
- **It gets `{}` as `input` and no user and no thread.** Its `access` is empty, `thread` is `none`, and every host operation it asks for is `denied`.
- **It sees the server as Kiroshi does.** Its `PATH`, home folder and account are those of the Agent that runs there, which can differ from those of a terminal. A program that your command installs into a folder outside the Agent's `PATH` is not found, so look in that folder as well, or say in the `text` what to start again.
- **It has 10 seconds.** Only look, and change nothing: it runs again and again. It runs beside people's calls on the same machine, so keep it light, such as looking for a file or a program. When it throws or takes longer, your plugin goes on working and the page says why Kiroshi cannot tell what is left. It ends earlier when the server or its Agent goes away, and runs again when they are back.

## 3. Implement frontend contributions (optional)

Export a self-contained ES module whose default export conforms to `FrontendPluginDefinition` with zero runtime imports of upstream T3 Code modules, Node built-ins, or credentials. Supported extension points:

| Point | Placement | Context |
| --- | --- | --- |
| `sidebar-page` | Icon in the sidebar's row of icons, opening `/kiroshi/<pluginId>/<pageId>` | `location` (`path`, `search`) |
| `thread-details-widget` | Block inside the thread details card | `thread`, `project`, `isServerThread` |
| `right-panel-tab` | Tab in the right panel beside the conversation | `thread`, `project`, `isServerThread`, `visible` |
| `thread-field` | Value for each listed thread, on its row and in T3 Code's filter menu | `threads`, `sink`, `signal`, operation hooks |
| `settings-section` | Panel on the plugin's page in **Settings → Plugins**, below its declared settings | `pluginId`, `settings`, `targets` |
| `composer-button` | Button beside the message box, or an entry in the Kiroshi menu there, that opens a popup | `thread`, `project`, `isServerThread` |
| `message-check` | An answer for each message the user sends, and choices above the message box | `thread`, `project`, `isServerThread`, `limitReached`, `message` |
| `message-action` | Under a message, beside its actions | `thread`, `message` with `messageId`, `role` and `text` |
| `thread-header` | Beside the thread details button | `thread`, `project`, `isServerThread` |
| `composer-below` | Below the message box on `side` (`left` or `right`) | `thread`, `project`, `isServerThread` |
| `composer-above` | A notice above the message box that cannot hold a send | `thread`, `project`, `isServerThread` |
| `cite-button` | A button with an `icon` in the comment editor | `thread`, `project`, `isServerThread` |
| `thread-menu` | Actions on one thread in the sidebar | `thread`, `project`, `isServerThread` |
| `group-menu` | Actions on a group in the sidebar | `groupId`, `threads` |

From `contractVersion` `1.4`, a `right-panel-tab` can supply a standalone SVG `icon` and ask for a `letter`, such as `"K"`. The icon appears in both surface lists and on the tab. If you omit it, Kiroshi uses the package icon or a puzzle piece. Choose a letter from A to Z. T3 Code keeps its letters, then the first surface in plugin order gets each remaining letter. A surface without a shortcut still opens by name.

Kiroshi uses each contribution’s title for its switch under **Where it shows** in **Settings → Plugins**. The switches of a `composer-button` and a `cite-button` say **Message box** and **Cite window** instead, followed by the title when your plugin has several there. Keep the ID stable so a person’s choice survives an update. With contract `1.4`, set `startsHidden: true` to show a place only after someone switches it on. Settings sections and message checks have no visibility switch.

Kiroshi ignores `sidebar-widget` in bundles through contract `1.3` and loads their other contributions. Remove it before moving to `1.4`.

`composer-button` needs `contractVersion` `1.2`, and an `icon`: a standalone SVG image that Kiroshi draws in one color. Its `mount` fills the popup each time the user opens it, and `host.close()` closes it. `settings-section` needs `1.1` or later. `message-check` needs `1.3` and the access `message.check`, as [Check a message before it is sent](check-messages.md) describes. The seven points after `message-check` need `1.4`. [Examples of each place](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/fixtures/places.ts) show how to register them. Return no menu entries or leave a view empty when an action does not apply.

With frontend contract `1.4`, a `sidebar-page` can add `observeDot({ setDot, signal })` beside `mount`. Read the current state on startup and after a reload, even while the page is closed. Call `setDot(true, "2 budgets need you")` to add those words to the tooltip and accessible name, or `setDot(true)` for the title alone. Call `setDot(false)` when the work is done. Stop listening when `signal` aborts. [Putting a dot on the icon](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/AUTHORING.md#putting-a-dot-on-the-icon) shows a subscription.

From `contractVersion` `1.3` on, a `sidebar-page` declares an `icon` too, and a `thread-field` an `icon`, a `singular` and a `plural`, such as `release` and `releases`. A field's choices can change while the window is open, with `sink.setChoices(choices)`. Pages and fields written for an earlier version keep working, with a general icon. [Opening a page from the sidebar](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/AUTHORING.md#opening-a-page-from-the-sidebar) and [Adding a field to the threads](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/AUTHORING.md#adding-a-field-to-the-threads) have examples.

Call backend operations through `host.callOperation(operationName, { target, input, thread, signal })`, read live settings for your plugin with `host.getSettings()` / `host.onSettingsChange(listener)`, hear that your data changed with `host.onDataChange(of, listener)` (from `contractVersion` `1.4`, see [Show changes at once](#show-changes-at-once)), open your plugin's page in **Settings → Plugins** with `host.openSettings()`, put text at the cursor of the message box with `host.insertComposerText(text, { thread })` (from `contractVersion` `1.2`), read the message box, open your own right panel tab or a project file, show a notification or start a thread with a prompt (also from `1.2`, see [Acting in T3 Code](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/AUTHORING.md#acting-in-t3-code)), honor `signal` (`AbortSignal`), return a `dispose()` handler for timers or listeners, and never attach global `window` or `document` listeners.

### Draw a row in thread details

Give a `thread-details-widget` one line at rest. Kiroshi supplies the left and right space and the divider. Mount the row directly in `element` without an outer margin. When you have nothing to show, clear the element with `element.replaceChildren()` and the space goes away.

With contract `1.4`, use `host.parts.row({ icon, label, value })` for a row with a small value at the end. Pass an element as `details` to expand it below the label. Replace the value with `action: host.parts.iconButton(title, icon, run)` for a separate button. Use `tone: "warning"` or `tone: "error"` to draw attention to a problem. For choices, use `menu: true` and call `host.parts.menu` from `activate`. Use `host.parts.popup` for your own content. You can draw the whole widget yourself too.

A row can be a link: pass `href` instead of `activate`. It opens where the person's T3 Code opens links, also with the middle button, and has T3 Code's menu for links. `host.openLink(url)` opens an address the same way from your own code. Both take `http` and `https` only. For a small form there are `host.parts.textField({ label, hint, value })` and `host.parts.button({ label, activate, weight })`. Say what is wrong at the field with its `setError(message)`. [Links and forms](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/AUTHORING.md#links-and-forms) has a complete example.

![A plugin in the thread details: a row that is a link with a pin beside it, and a form with an address that is not complete, a name, Cancel and Save](assets/plugin-form.png)

[Drawing in thread details](https://github.com/wyrd-company/kiroshi/blob/main/packages/frontend-extensions/AUTHORING.md#drawing-in-thread-details) shows how to connect the controls and capture your own plugin in dark and light.

### Keep cached data within one sign-in

The browser can keep your module loaded when someone else signs in. If you cache personal data in the module, declare `contractVersion` `1.4`. Read `signInSignal` on the view's `host` or directly on the context passed to `observe` or `check`.

- Compare the signal you kept with the current one before reusing cached data. Each sign-in gets a different `AbortSignal` object, even for the same person.
- Clear the cache when `signInSignal` aborts. Check `signInSignal.aborted` before saving a late result. The signal works even if the last view closed or settings never loaded.

A settings refresh, a reconnect or a remount keeps the same object. Keep using the separate `signal` to stop work for one view, observation or message check.

## 4. Validate against the published schemas

Validate your `package.json`, frontend contribution declarations, and API payloads against the published JSON Schemas in [Contracts and JSON Schemas](contracts-and-schemas.md), then stage and bind the package locally on a development Controller as described in [Manage plugins, policies, and layered configuration](manage-plugins-and-policies.md).

## 5. Publish it, and tell owners what is new

Add the keyword `kiroshi-plugin` to your `package.json`, so service owners find the plugin under **Add plugin**, and publish it on npm. When you publish a newer version under the `latest` tag, Kiroshi offers it to the owners who installed the plugin from there.

To keep a plugin inside your GitHub organization, publish it in GitHub's npm registry instead. Name the package after the organization, in lowercase, and point it there:

```json
{
  "name": "@acme-robotics/kiroshi-robot-logs",
  "keywords": ["kiroshi-plugin"],
  "publishConfig": { "registry": "https://npm.pkg.github.com" }
}
```

The keyword is needed there too, because GitHub leaves the `kiroshi` manifest out of what it says of a package, and Kiroshi downloads only the packages that have the keyword. An owner sees the plugin once they [add the organization](manage-plugins-and-policies.md#list-the-plugins-of-a-github-organization). GitHub's [guide to its npm registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry) says how to log in, and how a workflow publishes with its own token.

A package can be 16 MB large, on npm and on GitHub.

Pack a `CHANGELOG.md` with a heading for each version. Before an update, an owner reads the sections between their version and yours:

```markdown
## 1.1.0

- Notes can be pinned to a thread.

## 1.0.1

- Fixes notes that lost their line breaks.
```

The version can stand in brackets, after a `v`, or before a date, as in `## [1.1.0] - 2026-12-27`. Headings, lists, bold text, code and `https` links are drawn. Everything else shows as you wrote it.

An update changes the plugin for everyone at once and has no way back, so a new version has to read the data that earlier ones stored. The owner sees new uses before installing the update for everyone.
