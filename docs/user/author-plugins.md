---
title: Write a plugin's backend and publish it
product: kiroshi
order: 10
---

# Write a plugin's backend and publish it

A plugin is an npm package with a `kiroshi` manifest in its `package.json`. The manifest names a frontend that T3 Code loads, a backend that Kiroshi runs, or both. This page has the manifest, what a backend can do and how to publish. It assumes that you have written [your first plugin](first-plugin.md).

A plugin that uses what these pages describe needs Kiroshi 0.7.0, and one whose frontend declares `contractVersion: "1.5"` needs Kiroshi 0.8.0. Kiroshi refuses it on an older Controller or Agent and tells the owner why.

## The manifest

| Member of `kiroshi` | What it says |
| --- | --- |
| `pluginId` | Your name for the plugin, such as `acme.releases`. It never changes |
| `hostApi` | `"^1.0.0"`, or `"^1.1.0"` for a frontend with `contractVersion: "1.5"`, as [Choose the host API](#choose-the-host-api) says |
| `uses` | [What your plugin uses](#say-what-it-uses) |
| `configuration` | `title` and `description`, which people read in the lists of plugins, and [`settings`](plugin-settings.md), or `{}` without any. Without a `title`, people see the ID |
| `icon` | An SVG in its own colors, up to 8 KB. Without one, people see a letter |
| `frontend.module` | The file of [your frontend](plugin-interface.md) |
| `backend` | `runtime`, `module`, `backendContract: "1.6"` and the [`operations`](#answer-an-operation) |
| `connections` | [Services that your plugin calls](#call-a-service) |
| `places` | [Where it is meant to run](#say-where-it-runs), when Kiroshi should not work that out |

**Kiroshi installs no npm packages for yours.** Bundle what your backend imports, apart from what Node.js has built in. The published [JSON Schema](contracts-and-schemas.md) has every member.

### Choose the host API

`hostApi` is how your package says which Kiroshi it needs. Each Kiroshi release that raises the frontend contract raises the minor version of its host API too, so the `contractVersion` of your frontend decides the range:

| `contractVersion` of your frontend | `hostApi` | Runs on |
| --- | --- | --- |
| `1.4` or earlier, or no frontend | `"^1.0.0"` | Kiroshi 0.7.0 and later for `1.4` |
| `1.5` | `"^1.1.0"` | Kiroshi 0.8.0 and later |

With the right range, an owner of an older Kiroshi reads that your new version needs a newer Kiroshi, and the version they have keeps working. With `"^1.0.0"` and a frontend of contract 1.5, that Kiroshi installs the version and T3 Code then refuses to load its frontend. Raise the two together, and only when your frontend uses something that the later contract added.

### Say what it uses

An owner reads the list in words before they add your plugin, and adding it is the consent. Nobody is asked again, and Kiroshi refuses what you did not list.

| Entry of `uses` | What an owner reads |
| --- | --- |
| `state.read`, `state.write` | Keep data for threads, the team or each person |
| `shared.read`, `shared.write` | Read, change and delete data shared by everyone who uses this plugin |
| `agent.tools` | Gives agents tools |
| `config.read` | Nothing. It is your plugin's own settings |
| `account.read` | See the email address that a person signs in with, when they use the plugin |
| `thread.read` | Read the thread it runs in |
| `thread.command` | Run commands in the thread it runs in |
| `message.check` | See which thread and model a message goes to and hold it back before sending, without seeing its text |
| `connection.call:<plugin ID>.<name>` | Call, with the title of your connection |
| `plugin.invoke:<plugin ID>` | Run another plugin |
| `setup.changed` | Ask Kiroshi to check again whether setup is complete |

## Answer an operation

An operation is what your frontend, or another plugin, can ask your backend. The manifest declares it, and Kiroshi checks each `input` and `result` against the JSON Schemas there. `access` is the part of `uses` that this operation needs, and `thread` is `"required"` or `"none"`.

Each call runs in a process of its own, so nothing in memory stays for the next one. Kiroshi calls `invoke` with `{ operation, input, target, thread }`, and your answer is a pair:

| Answer | What it means |
| --- | --- |
| `[0, result]` | Done |
| `[1, { operation, input }]` | Ask Kiroshi for something, such as `state.read`. Its answer comes as `resume({ result })` or `resume({ error })` |
| `[2, { code, message }]` | It failed. The `code` starts with your plugin's ID and a slash |

Both functions are synchronous. With a generator, an operation still reads from top to bottom, as in [your first plugin](first-plugin.md#2-keep-the-decisions):

```js
function* rename({ name }) {
  const { value, revision } = yield ["state.read", { owner: "team", key: "release" }];
  yield ["state.write", { owner: "team", key: "release", value: { ...value, name }, expectedRevision: revision }];
  return {};
}

const operations = { "acme.releases/v1/rename": rename };
let steps;
const answer = ({ done, value }) => (done ? [0, value] : [1, { operation: value[0], input: value[1] }]);

export function invoke({ operation, input }) {
  steps = operations[operation](input);
  return answer(steps.next());
}

export function resume({ result, error }) {
  if (error) return [2, { code: "acme.releases/not-saved", message: "The name was not saved. Try again." }];
  return answer(steps.next(result));
}
```

A call can ask Kiroshi for up to 64 things and takes up to 30 seconds. An input and a result hold up to 256 KB. [Other limits and all errors](runtime-errors.md) have their own page. The [tools for agents](agent-tools.md) are functions of another shape: they are `async`, and call `kiroshi("state.read", input)`.

## Keep data

Each value has an owner. Take the first that fits:

| `owner` | What belongs to it | Who gets the same value |
| --- | --- | --- |
| `thread` | What was made in a thread or is about it, such as its links | Everyone who has the thread open, and its agents |
| `team` | What is not about one thread | Everyone |
| `person` | How their own window looks, or what is theirs by nature, such as a name | That person alone |

| Operation | Input | Result |
| --- | --- | --- |
| `state.read` | `{ owner, key }` | `{ key, exists, revision, value }`. `value` and `revision` are `null` when there is none |
| `state.write` | `{ owner, key, value, expectedRevision }` | `{ written: true, key, revision }` or `{ written: false, current }` |

Kiroshi finds the thread and the person from the call, so your plugin never names them. A new thread has its data before its first message is sent. `thread` without a thread, and `person` without a person, are refused as `denied`. A key has up to 128 characters, and a value up to 64 KB of JSON.

**Pass the `revision` that you read as `expectedRevision`.** People and agents write at the same time. For a value that must not exist yet, pass `null`. When somebody wrote in between, nothing is saved, and `current` has the value as it is now, in the shape that `state.read` gives. Apply your change to that and write again. Without `expectedRevision`, the write replaces whatever is there.

The data is not encrypted, and whoever runs the Controller can read it. Never keep a password, a token or a private key there. For a service that needs one, [declare a connection](#call-a-service).

### Share a list with the team

When a team has many things of one kind, such as prompts, give each its own entry. Then two people who change different ones never meet, and each entry says who changed it last.

| Operation | Input | Result |
| --- | --- | --- |
| `shared.list` | `{ prefix, after }`, both optional | `{ entries, next }`. Pass `next` as `after` until it is `null`. Entries come in the order of their whole keys |
| `shared.read` | `{ key }` | `{ entry }`, or `null` in it |
| `shared.write` | `{ key, value, expectedRevision }` | `{ written: true, entry }` or `{ written: false, current }`. `current` is the entry as it is now, or `null` |
| `shared.delete` | `{ key, expectedRevision }` | `{ deleted: true }` or `{ deleted: false, current }` |

List `shared.read` for the first two and `shared.write` for the others. An entry is `{ key, value, revision, updatedAt, updatedBy }`, with the time as in `2026-12-31T09:00:00.000Z`. `updatedBy.name` is `null` when no person made the change, such as an agent, or when their sign-in gives no name. Keys and values have the same limits as above. Here `expectedRevision` is always needed, with `null` for a new key. When a person's change meets somebody else's, show them `current` and let them decide. All entries of a plugin hold up to 4 MB. A delete is final.

`state.read` finds one value, and nothing lists the data of all threads. For a list over threads, such as every thread's preview, keep one shared entry for each. **Do not put a thread's ID into a key:** it can be hundreds of characters long. Put it into the value, and make the key from it:

```js
import { createHash } from "node:crypto";

const keyOf = (thread) => `preview/${createHash("sha256").update(JSON.stringify([thread.environmentId, thread.threadId])).digest("hex")}`;
```

### Answer many windows at once

When data changes, each open window [reads again](plugin-interface.md#show-changes-at-once) at the same moment. Your plugin runs four calls at once and lets 32 wait, so some could be refused. List the operations that only read and answer everyone the same:

```json
"sharedReads": ["acme.releases/v1/list"]
```

Kiroshi then runs one for all who ask with the same input in the same thread at the same time, after it has checked each of them. Such a run has no person and can only read: `config.read`, `state.read` for a thread or the team, `shared.list`, `shared.read` and `thread.read`.

## Know whose call it is

A call belongs to its thread, or to the team when there is none. There is a person only when they began it:

| What began the call | Is there a person? |
| --- | --- |
| Your frontend | Yes |
| An agent that uses a tool | No |
| A new thread, through a [trigger](#start-with-a-new-thread) | No |
| A [job](#run-on-a-schedule) with `"scope": "shared"` | No |
| A job with `"scope": "user"` | Yes, who turned it on |

Without a person, `config.read` gives the team's settings, and a person's data is `denied`. Your plugin does not learn who opened a thread, so do not look for them.

### Know who the person is

`account.read` gives `{ email }`, the address that the person who began the call signs in with. Use it when an owner names people in your settings and you have to know who is who. What somebody types into a setting proves nothing. Compare addresses without regard to upper and lower case.

`email` is `null` when it does not say who they are: the sign-in provider gives none or has not verified it, somebody else has the same one, or the person has no sign-in that still counts. Kiroshi believes a provider that says nothing about verifying, such as Microsoft Entra ID, where people may be able to change their address. Without a person, `account.read` is `denied`.

Your plugin does not get the person's name from a call. When others should see who did something, such as who answered a question, keep it as a [shared entry](#share-a-list-with-the-team): Kiroshi gives you the name of who changed it last.

### Start with a new thread

A trigger runs an operation once for each new thread:

```json
"triggers": [{ "name": "on-new-thread", "event": "thread.created", "operation": "acme.releases/v1/on-thread", "target": "thread-server" }]
```

Its input is `{ event: "thread.created", thread: { environmentId, threadId } }`. `target` is `"thread-server"` or `"controller"`. When the server's Agent is away, the trigger waits for up to ten minutes. One that was interrupted does not run again, so do not count on it for what a thread cannot do without.

### Run on a schedule

A job runs an operation again and again, also while no window is open:

```json
"jobs": [{ "name": "refresh", "operation": "acme.releases/v1/refresh", "schedule": { "intervalMs": 900000 }, "scope": "shared", "target": "controller" }]
```

A job starts off, and no page has a switch for it. Somebody sends `POST /api/jobs` with `{ "pluginId": "acme.releases", "job": "refresh" }` and their session, a service owner for a shared one. `target` can also be `"server"` or `"assigned-agents"`.

## Read a thread and act in it

`thread.read` with `{ only: "thread" }` gives `{ thread }`, T3 Code's record of the thread, with its `title`, `projectId`, `branch` and `lineage`. With `{}` you also get its messages, which fails when they are more than 256 KB.

`thread.command` sends one of T3 Code's own thread commands, as `{ command, args }`. These commands are T3 Code's and can change with it.

The command always acts in the thread the call runs in: Kiroshi sets its thread for you, and refuses as `invalid_input` with reason `target_conflict` anything that would reach another thread:

- a command that creates or acts on another thread: `thread.create`, `thread.fork`, `thread.merge_back`, `delegated_task.request` and `thread.created.record`;
- a command that T3 Code carries over to other threads: `thread.archive`, `thread.unarchive` and `thread.delete` also change the thread's side chats, and `thread.delete` the threads of its delegated tasks;
- `thread.stop` without `stopDelegatedTasks: false`, and `run.interrupt` with `holdQueue: true`, which also stop the threads of the tasks this thread delegated;
- `args` that name another thread or server anywhere, such as another thread attached to a message as context. Free-form data such as the JSON Schema in `outputSchema` can use any field names.

A command that T3 Code does not define is `invalid_input` with `malformed_request`.

Both work with the access of the person who began the call to that server, or without a person with that of the server's Agent. They answer `unavailable` when the Agent is away or lacks [local access](manage-agents.md#let-plugins-work-without-a-person). T3 Code refuses what would change the server for everyone, such as signing out its account at the provider, as `backend_failed`.

## Call a service

Declare each service that your backend calls:

```json
"connections": [{ "name": "issues", "title": "Issue tracker", "actions": ["list"], "credential": true }]
```

A service owner [enters its address and credential](manage-plugins-and-policies.md#connect-a-plugin-to-a-service) on your plugin's page. Kiroshi adds the credential to each call, and your plugin never sees it. For the plugin `acme.releases`, list `connection.call:acme.releases.issues` in `uses` and in the operation's `access`, and call:

```js
const issues = yield ["connection.call", { connection: "acme.releases.issues", action: "list", payload: { state: "open" } }];
```

A call answers `denied` until an owner has entered an address. When the service has to know that a person began the call and not an agent, [have Kiroshi sign it](signed-calls.md).

## Use another plugin

List `plugin.invoke:<plugin ID>` and name the plugin in `dependencies`, such as `{ "acme.calendar": "^1.0.0" }`. Then ask it for one of its operations:

```js
const free = yield ["plugin.invoke", { operation: "acme.calendar/v1/free-days", target: { kind: "controller" }, input: {} }];
```

The call stays the one that began: the same thread, and the same person or none.

## Say where it runs

Kiroshi works out from the manifest where your plugin is meant to run. The first line that fits counts:

| Your plugin | Where |
| --- | --- |
| Has tools and no operations, or `"requires": ["server-host"]` in its `backend` | Beside T3 Code servers only |
| Otherwise has tools, or a job or trigger for a server | On the Controller and beside T3 Code servers |
| Any other | On the Controller |

A plugin that reads files or runs programs belongs beside a server, and its frontend calls it there with `target: { kind: "server", environmentId }`. When the table does not fit, say `"places": ["controller"]`, `["server"]` or both. The backend runs as the account that runs Kiroshi in that place.

### Say what is left to do on a server

When your plugin needs something on a server that Kiroshi cannot do, such as a program that has to be installed, name an operation as `check` in `backend`:

```js
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const isInstalled = (program) => (process.env.PATH ?? "").split(delimiter).some((folder) => existsSync(join(folder, program)));

export const invoke = ({ target }) =>
  target.kind === "controller" || isInstalled("release-helper")
    ? [0, { state: "ready" }]
    : [0, {
        state: "action-needed",
        title: "Install the release helper",
        text: "Releases reads your tags through a small program.",
        command: "npm install --global @acme/release-helper",
      }];
export const resume = (outcome) => [0, outcome];
```

An owner [sees the step](manage-plugins-and-policies.md#do-what-a-plugin-needs-on-a-server) beside the server and runs the command there. Answer one step at a time.

The operation has an empty `access` and `"thread": "none"`, and only Kiroshi calls it. Only look and change nothing: it runs often, has 10 seconds, and sees the `PATH` and home folder of the Agent, which can differ from a terminal's. `title` has up to 100 characters, and `text` and `command` up to 1,000 each, without characters that people cannot see.

## Write it in WebAssembly

Set `runtime` to `"wasm"` and compile a WebAssembly v1 module without imports. It exports:

- a 32-bit `memory` with a maximum of up to 64 MB
- `alloc(i32) -> i32`, `invoke(i32, i32) -> i32` and `resume(i32, i32) -> i32`, which take a pointer and a length

A result points to 12 bytes, little-endian: the tag, the offset and the length of its JSON in UTF-8. The tags are those of the pairs above. A module cannot export tools or `checkSetup`.

## Find out why it fails

When your backend throws, the caller gets `backend_failed` and no more. The reason is in the log of the Kiroshi that ran it, the Controller's or, beside a server, its Agent's. Look for a line with `plugin-failed`: `pluginSays` has the last lines that you wrote with `console.error`, and the error that you threw. What you wrote with `console.log` is not there. For `checkSetup`, the line leaves your words out, because a person has just typed what it checks.

You can also run it by itself. `invoke` and `resume` are plain functions, and you play Kiroshi:

```sh
node --input-type=module --eval '
import { invoke, resume } from "./backend.mjs";
console.log(invoke({ operation: "acme.releases/v1/rename", input: { name: "Spring" } }));
console.log(resume({ result: { exists: true, revision: 1, value: { name: "Winter" } } }));
'
```

Each line is what your backend asks for or answers next. An `invalid_reply` means that the last one does not fit your manifest.

## Check it with types and schemas

The types of the frontend are not on npm. Take them from Kiroshi's repository at the release that you write for:

```sh
pnpm add --save-dev "github:wyrd-company/kiroshi#0.7.0&path:/packages/frontend-extensions" typescript
```

npm cannot install a folder of a repository. Clone it beside your plugin and install the folder from there:

```sh
git clone --depth 1 --branch 0.7.0 https://github.com/wyrd-company/kiroshi ../kiroshi
npm install --save-dev ../kiroshi/packages/frontend-extensions typescript
```

In plain JavaScript, name the type in a comment:

```js
// @ts-check
/** @type {import("@wyrd-company/kiroshi-frontend-extensions").FrontendPluginDefinition} */
export default { pluginId: "acme.releases", contractVersion: "1.4", contributions: [] };
```

```sh
npx tsc --noEmit --strict false --allowJs --checkJs --skipLibCheck --allowImportingTsExtensions --module nodenext --target esnext --lib esnext,dom frontend.mjs
```

With `--strict false`, the checker finds wrong names and wrong kinds of values, and leaves the rest of your JavaScript alone. It cannot know what your operation answers, so name that where you call it, as in `/** @type {{ result: { count: number } }} */` above `const { result } = await host.callOperation(…)`. An answer with `ok` is told apart with `answer.ok === false`. In TypeScript with strict checks, write `host.parts!`: the types mark most members of `host` as optional, because older versions lacked them. With `contractVersion: "1.4"` they are always there. **Import only types,** so that your published plugin does not depend on the package.

Kiroshi checks the manifest when an owner reviews your package, and names each mistake. The [JSON Schemas](contracts-and-schemas.md) check it in your editor.

## Publish it

Add the keyword `kiroshi-plugin` to your `package.json` and publish the package to npm. Service owners then find it under **Add plugin**. A newer version under the tag `latest` is offered to the owners who have it. A package can be 16 MB large.

To keep it inside your GitHub organization, publish it to GitHub's npm registry, with the organization as its scope, in lowercase. The keyword is needed there too:

```json
{
  "name": "@acme-robotics/kiroshi-releases",
  "keywords": ["kiroshi-plugin"],
  "publishConfig": { "registry": "https://npm.pkg.github.com" }
}
```

Owners see it once they [add the organization](manage-plugins-and-policies.md#list-the-plugins-of-a-github-organization). GitHub says [how to log in and publish](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry).

### Tell owners what is new

Pack a `CHANGELOG.md`. Before an update, an owner reads the sections between their version and yours:

```markdown
## 1.1.0

- A release can have a date.
```

An update applies to everyone at once and has no way back, so a new version has to read the data that earlier ones stored.

**When you move a plugin from 0.6,** replace `access` with `uses`, set `backendContract` to `"1.6"` and `contractVersion` to `"1.4"`, name an `owner` for all data, and remove each `sidebar-widget`, which has no place any more. What 0.6 stored is under `owner: "person"`. An operation's old `tool` gives agents nothing: [export tools](agent-tools.md).
