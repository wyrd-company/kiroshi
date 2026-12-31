---
title: Manage plugins, policies, and layered configuration
product: kiroshi
order: 9
---

# Manage plugins, policies, and layered configuration

Service owners add plugins, choose where they run, and publish versioned team base configuration layers through the Controller's `/controller` web UI or its HTTP API.

## Open the Controller's page

Open `/controller` at your Controller's address, such as `http://127.0.0.1:3780/controller`. The page takes you to your identity provider and brings you back signed in, to the address you opened. When you are already signed in there, you press and type nothing. The page opens on **Plugins**, the plugins you have installed. **Servers** shows their connections, **People** shows who has signed in, and **Activity** records what owners changed. Policies, bindings and configuration layers are under **Advanced**. After you sign out, and when the identity provider cannot be reached, the page waits for you to choose **Sign in**.

The bottom of the page shows your Controller's version. Choose **Raise an issue** to open a new GitHub issue with the version already filled in.

Each browser tab signs in for itself. It stays signed in for 12 hours, or for [`session-ttl`](cli-and-configuration.md) when you set that to less. In T3 Code Desktop a sign-in lasts `session-ttl` at most, which is 30 days by default.

To end someone's sessions, follow [Sign someone out of Kiroshi](sign-people-out.md) or send `POST /api/people/<userId>/sign-out` as a service owner, with a `userId` from `GET /api/people`.

## 1. Add a plugin

![Adding the plugin Issue Links from the list: choosing Add plugin, then View, then Add Issue Links, until it runs on the Controller and one server](assets/controller-add-plugin.gif)

The recording chooses **Add plugin** on an empty start page, **View** beside Issue Links in the list, and **Add Issue Links**. The plugin's page then shows it running on the Kiroshi Controller and on the server studio.

1. On **Plugins**, choose **Add plugin**. The page lists the plugins published on npm and those of the [GitHub organizations you added](#list-the-plugins-of-a-github-organization), with who published each and which repository it was built from. A plugin that says **Nothing proves where its code comes from** could have been built from anything. Type in the search box to narrow the list, or type the exact name of a package that is not in it.
2. Choose **View** beside a plugin. Kiroshi fetches the package and checks it without running its code.
3. Read **What it can do**: the permissions each user is asked for, and what the plugin's code can read. A plugin with a JavaScript backend can read everything that the account Kiroshi runs under can read, on the Controller's machine, which loads it once to check it, and on each server where it runs. A plugin with a part in T3 Code can do everything there that T3 Code's own window can do. Add it only if you trust its publisher.
4. Choose where it runs. **Everywhere it can run** includes servers you approve later. With **Only where I choose**, a place that cannot run the plugin says why.
5. Choose who uses it. **On for everyone** turns it on for each user until they turn it off. When the plugin runs on servers, T3 Code then also [connects Kiroshi](use-plugins.md#plugins-that-run-on-your-t3-code-servers) to those servers for each of them. **Required** turns it on for everyone and starts with the settings the plugin suggests. You can [choose what people must fill in](#require-a-plugin-and-check-who-has-finished) on the plugin's **People** view once you add it. **People turn it on** leaves it off until a user turns it on.
6. Choose **Add**. This also approves the plugin's required permissions for you. Every other user approves them in T3 Code, under **Settings → Plugins**.

![The Add plugin screen with Required selected, showing which settings people will be asked for](assets/controller-add-plugin.png)

When something changed while you were reading, such as a server that joined, nothing is added. The screen shows what the plugin's code can read now, and you choose **Add** again.

### List the plugins of a GitHub organization

![Adding the GitHub organization acme-robotics with a token, then its plugin Robot Logs, until it runs on the Controller and one server](assets/controller-add-organization.gif)

The recording chooses **Add GitHub organization** on **Add a plugin**, enters the name acme-robotics and a token, and chooses **Add organization**. The list then shows the organization's plugins before those from npm. **View** beside Robot Logs and **Add Robot Logs** add it as any other plugin.

An organization can keep plugins for itself in GitHub's npm registry. GitHub gives them only to someone with a token, also when they are public.

1. On GitHub, create a [classic token](https://github.com/settings/tokens/new?scopes=read:packages&description=Kiroshi) with the scope `read:packages` and nothing else. Its owner has to be able to read the organization's packages. When your organization uses single sign-on, authorize the token for it.
2. On **Plugins**, choose **Add plugin**, then **Add GitHub organization**.
3. Enter the organization's name as it is in its address on GitHub, and the token. With OpenBao, choose **Use one that is in OpenBao already** to name where the token is instead.
4. Choose **Add organization**. Kiroshi lists the packages with the token first, and keeps it only when that works.

The list shows each npm package of the organization whose `package.json` has `kiroshi-plugin` among its `keywords`. To find one without the keyword, type its full name, such as `@acme-robotics/kiroshi-robot-logs`. Nothing proves which repository a package on GitHub was built from, so its publisher is all you have to go by.

A plugin gets newer versions only from where it came from. A package with the same name on npm is another plugin to Kiroshi, and the list shows both.

Kiroshi sends the token to `api.github.com` and `npm.pkg.github.com` and to no other address. It keeps the token in OpenBao when the Controller is connected to one, as [Keep credentials in OpenBao](keep-secrets-in-openbao.md) describes, and otherwise in a file that only its own account can read.

![The page saying that GitHub needs another token for acme-robotics, with a button to enter one, above the plugins from npm](assets/controller-organization-token.png)

| What the page says | What to do |
| --- | --- |
| **GitHub needs another token** | GitHub no longer accepts the token, or it is gone from OpenBao. Create another one and choose **Enter another token**. To replace a token before it expires, choose **Token** beside the organization's name. The one in use stays until the other one works |
| The organization **is not available right now** | GitHub does not answer, or wants no more requests for a while. Choose **Try again** later. The other sources stay listed |
| The organization **has no plugin to list** | None of its packages has the keyword. Add it and publish the package again, or type the package's full name |

To remove an organization, choose the cross beside its name. Its plugins leave the list, and the ones you installed keep working without updates. Kiroshi deletes the token that it kept. Delete the token on GitHub too when nothing else uses it.

### See whether a plugin works and change where it runs

![The start page with three installed plugins, who uses each and whether it works](assets/controller-plugins.png)

**Plugins** shows for each plugin how many people use it and whether it works. Choose a plugin to see each place it runs:

![A plugin's page, with the places it runs and who uses it](assets/controller-plugin.png)

| State | What it means |
| --- | --- |
| Running | The plugin answers there |
| One step left | The plugin needs something there that Kiroshi cannot do. Choose **Show it** to [see what](#do-what-a-plugin-needs-on-a-server) |
| Running, not checked | The plugin answers there, and Kiroshi cannot tell whether [something is left to do](#do-what-a-plugin-needs-on-a-server). The page says why |
| Installing | The server is fetching the plugin |
| Offline | The server's Agent is not connected. It catches up by itself when it is back |
| Not paired yet | Kiroshi has no connection to this T3 Code server for anyone yet. It makes one when somebody who uses the plugin opens T3 Code with this server. [When it stays](manage-agents.md#2-approve-the-agent-on-the-controller), the connection did not succeed |
| T3 Code does not answer | The Agent is connected, and cannot reach the T3 Code server beside it |
| Cannot run here | The place does not meet a requirement of the plugin. The page names it and what to update there, also for a plugin that runs everywhere it can |
| Waiting for you | The plugin's code could read something there that no owner has allowed. Choose **Review**, read what it is, and choose **Run it** |

A plugin waits for you in a place that begins to fit it later, such as after you update that server's Node.js, and on an installation that starts to run a Controller and an Agent together, because the plugin's code can then read what both keep.

**Change where it runs** offers the same choice as adding the plugin. To stop a plugin everywhere and keep it installed, choose **Only where I choose** and clear every place. **Versions** shows the installed version, a newer one when there is one, and where the package comes from, and removes the plugin. The repository a version was built from is there when you added that version from the list.

### Do what a plugin needs on a server

![Doing the step that is left for the plugin Commit Identity: choosing Show it beside the server studio, copying the command, running it in a terminal there, and choosing Check again, until nothing is left to do](assets/controller-plugin-step.gif)

The recording chooses **Show it** beside the server studio on the page of Commit Identity, reads the step and chooses **Copy command**. It runs the command in a terminal on studio and chooses **Check again**. The page then says that nothing is left to do there.

Some plugins need something on a server that Kiroshi cannot do, such as a program in front of `git`. Beside that server, the plugin's page says **One step left**.

1. On **Plugins**, choose the plugin.
2. Under **Where it runs**, choose **Show it** beside the server.
3. Read the step, choose **Copy command**, and run the command yourself on that server. It comes from the plugin's author, and Kiroshi never runs it. When the page has no **Copy command**, because you opened it with `http://` from another machine, select the command and copy it.
4. Choose **Check again**. When another step is left, the page shows that one next.

![The step that is left on a server, with the command to run there](assets/controller-plugin-step.png)

Kiroshi asks such a plugin what is left by itself, once it runs on a server and when the server was away. When the plugin gives no answer within 10 seconds, or one that Kiroshi cannot use, the place says **Running, not checked** with the reason, and the plugin keeps running there. Choose **Check again** to ask once more.

### Require a plugin and check who has finished

![Requiring Commit Identity, adding SSH public key to the required settings, putting setup first and seeing who still needs to set up the plugin](assets/controller-plugin-people.gif)

The recording adds Commit Identity as **Required** using the suggested settings. On **People**, it adds **SSH public key**, chooses **Put it before everything else**, and saves. The table shows who has finished and what each person still needs.

1. On **Plugins**, open the plugin and choose **People**. You can also follow **Choose which ones are required** from **Each person's own** in **Settings**.
2. In **Who uses it**, choose **Required**. In **What each person must fill in**, select the settings every person needs to provide. Kiroshi starts with the plugin's suggestions and shows how many people your choices would ask to set up the plugin.
3. Leave **Remind them** selected if people can work while they finish setup. Choose **Put it before everything else** to show only sign-in and the required setup in T3 Code with Kiroshi until they finish. Running work continues underneath. The bundled frontend, the mobile app and other clients never show this screen. The guide for users shows [the screen and what helps when they cannot finish](use-plugins.md#when-the-setup-comes-before-everything-else).
4. Choose **Save**. Kiroshi tells you who is asked and when. The **People** table shows who has finished and which settings or permissions are still missing. Return to the page to see updated progress.

When you put a setup before everything else by mistake, open this page in a browser, choose **Remind them** and then **Save**. The windows of people who are signed in are free at once. One that waits for somebody to sign in follows when it comes to the front, and after a minute at the latest.

![The People view for Commit Identity, showing what the owner requires and each person's setup progress](assets/controller-plugin-people.png)

### Set a plugin's values for everyone

![Setting up the plugin Review Desk: opening Settings, entering the address and the credential of its issue tracker, then setting two reviewers for each change that nobody can change](assets/controller-plugin-settings.gif)

The recording opens **Settings** on the page of Review Desk. It enters the address and the credential of the issue tracker and chooses **Save connection**, until the page says where the credential is kept. Then it types 2 as **Reviewers for each change**, chooses **No, same for all** beside it, and chooses **Save**.

1. On **Plugins**, choose the plugin, and then **Settings**.
2. Under **Only for owners**, fill in what the plugin asks of service owners. Users never see these settings.
3. Under **For everyone**, set the values that users start with. **Not set** means that a setting has no value for everyone. Empty the input, or choose **Clear**, to return to that.
4. Beside a value, choose whether people can change it. With **No, same for all**, your value holds for everyone, and T3 Code shows it without a control. What a user chose before comes back when you choose **Yes** again.
5. Choose **Save**. Your changes apply to everyone at once.

![The Settings view of a plugin with its connections, the settings for owners and a control for each kind of setting](assets/controller-plugin-settings.png)

**Each person's own** names the settings that every user fills in for themselves in T3 Code, such as a name. You cannot set those.

The page says beside a setting what is wrong with it, and saves nothing until it is right. A setting whose plugin does not say what belongs in it takes JSON.

When another owner saves while you are editing, your changes stay and the other settings show the newest values. A setting that you both changed shows the other owner's value below yours. Choose **Use it** to take that one, or save again to keep yours. When a setting takes something else since you started, such as after an update of the plugin, your change stays and the page says so. **Drop my change** shows the setting as it is now.

![The Settings view after another owner saved first, with their value shown below the edited one](assets/controller-plugin-settings-two-owners.png)

Kiroshi keeps these values as plain text. A password or a token belongs in a connection.

### Connect a plugin to a service

A plugin that calls an outside service, such as an issue tracker, shows it in **Settings** under **Connections**. Only service owners see it, and only this plugin can use it.

1. Enter the **Address** of the service, with `https://` or `http://`. Every machine that runs the plugin calls the service from there and has to reach the address. `http://localhost:<port>` means the machine that makes the call, which for a plugin on a server is that server's own.
2. When the service needs a credential, such as an access token, choose **Enter it here** and paste it. Kiroshi sends it as a bearer token with each call of a version that asks for one, and never shows it again. When Kiroshi is [connected to OpenBao](keep-secrets-in-openbao.md), it keeps the credential there, or you choose **Use one that is in OpenBao already** and enter its path and key.
3. Choose **Save connection**. The plugin can call the service at once.

You need no other setting for the address: saving it allows Kiroshi to call it for this connection. Kiroshi still refuses its own address and addresses that it never calls, such as `http://169.254.169.254`, and it follows no redirect, so enter the address that the service answers at. When a name leads to such an address later, the plugin's calls fail. Prefer `https://`: with `http://`, whoever controls the name can send the calls and the credential to another machine.

To change the credential, choose **Replace it**. **Remove** ends the connection and deletes the credential that Kiroshi keeps.

An update of a plugin can stop asking for a credential, for example when Kiroshi signs its calls instead. The form then asks for none, and Kiroshi neither reads nor sends the one that it has stored. That one stays, so a version that asks for a credential again gets it, at the address that is saved by then. To delete it and keep the address, send `"credential": null` with the address to `PUT /api/plugins/<plugin-id>/connections/<name>`.

A plugin can have Kiroshi sign the calls of a connection. The service then learns who uses the plugin, by their name and by how your sign-in provider identifies them, and whether a person, an agent, a job or a trigger began each call. The form does not say which connections are signed, so ask the plugin's author or read `kiroshi.connections` in its `package.json`. [Check who began a call to your service](signed-calls.md) says what is sent.

### Update a plugin

![Updating the plugin Issue Links: choosing Update to 1.3.0 on the start page, reading what is new, and choosing Update to 1.3.0, until the new version runs on the Controller and two servers](assets/controller-update-plugin.gif)

The recording chooses **Update to 1.3.0** beside Issue Links on the start page, reads what is new and what the new version can do, and chooses **Update to 1.3.0** below it. The plugin's page then shows the new version running on the Kiroshi Controller and on two servers.

Kiroshi looks for a newer version of each plugin that came from npm or from one of your GitHub organizations when it starts, every six hours, and when a service owner opens the start page. When npm or GitHub asks Kiroshi to wait, it waits for as long as they say. Only service owners are told.

In T3 Code, choose **Review update** in the sidebar, in **Settings → Plugins**, or beside the version on the plugin’s page. A sign-in or required setup takes priority in the sidebar. When several updates are available, **Review updates** opens the Controller’s start page so you can pick one. If you’re already signed in at your identity provider, the browser takes you straight to the page you opened. When the update is installed, its notice clears in every open T3 Code window.

![The start page saying that three updates are available, with a button for each](assets/controller-updates.png)

1. On **Plugins**, choose **Update to** with the version beside the plugin.
2. Read **What's new**, which the plugin's author wrote, and **What it can do**. It also names each server that the new version starts on. A new permission is asked of each user who uses the plugin. The plugin waits for each of them until they approve it, and updating approves it for you.
3. Choose **Update to** with the version. Each place installs the new version, and calls that are running finish on the old one. There is no way back to the version before.

![The page for an update, with what is new, a new permission and what the code can read](assets/controller-update-plugin.png)

When the new version does not fit your setup, the page says so and nothing changes until you decide:

- **A server cannot run it.** The page names the server and what it lacks. Update that server, or choose **Stop on** the server **and update** to stop the plugin there and update it everywhere else. A plugin that ran everywhere then runs only in the places that are left, and you choose servers you add later on its page. When one of your own [policies](#2-bind-plugins-to-targets-with-policies) runs the plugin there, change that policy first.
- **It does not accept some of your team settings.** Under **Your team settings**, remove each one or set another value. They are published with the update.
- **npm or GitHub does not answer, or the new version's code does not start.** The installed version keeps working.

![The page for an update that the server build box cannot run, because its Node.js is too old](assets/controller-update-unfit.png)

To install a package from a local folder or another registry, or a newer version of a plugin that came from there, open **Advanced** and choose **Plugin packages**. Enter where the package is, choose **Stage & inspect package**, and then **Trust & pin package**. A plugin you install this way for the first time runs nowhere until you choose where on its page.

### Add a plugin through the API

Kiroshi disables all npm lifecycle scripts during staging, packing, Controller installation, and registry-free Agent sync.

1. **Find a published plugin (`GET /api/plugin-catalog`):** lists the npm packages with the keyword `kiroshi-plugin`, with who published each. Add `?query=<words>` to search, or give an exact package name. With `Kiroshi-Api-Version: 1.3` it also lists the plugins of the GitHub organizations you added, and `&source=github:<organization>` or `&source=npm` asks one source alone. The full name of a package of one of your organizations goes to GitHub, and to npm only when GitHub has no such package. Each source has a state: `listed`, `unreachable`, or `refused` when GitHub does not accept its token.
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

To install a newer version of a plugin, [update it](#update-a-plugin-through-the-api), which leaves alone who uses it and what you require. Adding it again sets both anew. A plugin that is required already keeps the settings you ask for and whether they come first, when you send `"required"` again and in any request with an API version before `1.3`. With `1.3`, `"on"` and `"off"` lift the requirement.

To change where a plugin runs, send `{"change":{"kind":"plugin.place","pluginId":"<plugin-id>","places":"everywhere"}}` to `POST /api/v1/changes`. When the answer is `confirmation_required`, send its `exposure` back as `confirm`. `GET /api/plugins` lists the places of each installed plugin.

A plugin that begins to fit an Agent later waits there as `exposure_unconfirmed` until you confirm it with a `placement.confirm` change.

### Manage GitHub organizations through the API

These requests need a service owner and `Kiroshi-Api-Version: 1.3`. No answer holds a token.

| Request | What it does |
| --- | --- |
| `GET /api/plugin-sources` | Lists the sources, how each token is kept, and where the next one goes (`keepsTokens`) |
| `POST /api/plugin-sources` | Adds an organization with `{"organization":"<name>","token":{"value":"<token>"}}`. For a token that OpenBao holds, send `{"path":"<path>","key":"<key>"}` as the `token`, with a `mount` when it is another than Kiroshi's |
| `PUT /api/plugin-sources/<organization>` | Gives it another token, as `{"token":{"value":"<token>"}}` |
| `DELETE /api/plugin-sources/<organization>` | Removes it and the token that Kiroshi wrote |

Kiroshi refuses with `source_refused` when GitHub knows no such organization or the token cannot read its packages, with `source_exists` or `unknown_source` when the organization is among the sources already or is none of them, and with the [reasons for a secret](keep-secrets-in-openbao.md#when-kiroshi-refuses-a-credential) when it cannot keep or read the token. When GitHub does not answer, the reason is `source_unreachable`. Nothing changes in each case, and the token in use stays.

### Update a plugin through the API

`GET /api/plugins` gives a service owner the `update` of each plugin, the newer version and when it was published, or `null`. On the event WebSocket, an API `1.3` connection that subscribes to the topic `plugins` hears when a plugin is installed, updated or removed. Service owners also hear `update_changed` when a newer version is found.

1. **Stage the version (`POST /api/plugins/stage`):** send `{"pluginId":"<plugin-id>","version":"<version>"}` with `Kiroshi-Api-Version: 1.3`. Kiroshi fetches it from where the plugin came from and runs none of its code. The answer holds the notes from the package's changelog, the permissions it adds and removes, how many people have to approve something, what its code can read, the places it has to leave as `blocked`, and the team settings it does not accept as `conflicts`. Its `offer` holds the `places` and `confirm` to send when you leave everything as Kiroshi suggests, and names each place that the update starts the plugin on.
2. **Install it (`POST /api/plugins/update`):** send the members of the table. The version is trusted and pinned, and its added required permissions are approved for you, as one change.

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/plugins/update \
  -H "Kiroshi-Api-Version: 1.3" \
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

Kiroshi refuses the update as it refuses adding a plugin, and with `incompatible_upgrade` when the version is not newer, when it leaves a place that `places` does not give up (naming each), or when it does not accept the team settings (with the `conflicts`). The installed version keeps running after every refusal.

### Read what is left to do through the API

For a plugin that says what it needs on a server, `GET /api/plugins` gives a service owner `checks`: the `target` and the `result` of each place where the plugin is active. The `state` of a `result` is one of these:

| State | What it means |
| --- | --- |
| `ready` | Nothing is left to do there |
| `action-needed` | One step is left, with a `title`, a `text` and the `command` that a person runs there |
| `unknown` | Kiroshi does not know. The `reason` is `not_checked` before the first answer, `failed`, `timeout` after 10 seconds, `invalid_answer`, or `agent_protocol` when the Agent is of a Kiroshi that has no checks |

`POST /api/plugins/<plugin-id>/check` with `Kiroshi-Api-Version: 1.3` checks one place again and answers with its `target` and `result`:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/plugins/example.notes/check \
  -H "Kiroshi-Api-Version: 1.3" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{ "target": { "kind": "agent", "agentId": "<agent-id>", "environmentId": "<environment-id>" } }'
```

For the Controller itself, send `{ "kind": "controller" }` as the target. Kiroshi refuses with `unavailable` and the reason when the plugin is not active there, and with `unknown_operation` when the plugin declares no check. On the event WebSocket, service owners who subscribe to `plugins` hear `check_changed` when a place has another result than before.

### Trust a version without running it

**Trust and pin (`POST /api/plugins/trust`)** validates dependencies, target compatibility, and backend exports as adding does, then pins `(pluginId, version, integrity, runtime)`. Switching runtimes (`javascript` ↔ `wasm`) requires explicit fresh confirmation. The plugin runs on zero targets until you place it or a policy binding assigns it.

### Versions Kiroshi refuses

- **An older version than the pinned one,** whichever request brings it (`incompatible_upgrade`, naming the pinned version). None of its code is loaded, and the working version stays.
- **A version from somewhere else than the installed plugin,** also under **Advanced** (`incompatible_upgrade`, naming both places). A package on npm and one with the same name in a GitHub organization, in another registry or in a folder are different plugins to Kiroshi, because different people can own them. To change where a plugin comes from, [remove it](#4-replace-a-faulty-version-or-remove-a-plugin) and add it again. Then set again what you required of people, what you locked, the owner settings, and where it runs. What people set, allowed and saved comes back.
- **A version that a place it runs on cannot run,** also while that Agent is offline (`incompatible_upgrade`, naming the Agent).
- **A version that is not meant for a place it runs on,** such as one for the Controller alone while the plugin also runs on servers (`incompatible_upgrade`, naming each Agent). Choose where the plugin runs first, or update it on its page, which asks you.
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

On the plugin's page, use [People to require it](#require-a-plugin-and-check-who-has-finished) and [Settings to lock a setting or set owner settings](#set-a-plugins-values-for-everyone). In a program, beside `layer` and `schemas`, `POST /api/configuration/base` takes what you decide for each plugin:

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

T3 Code asks each user who has not filled in everything, once on each computer and again when you require more. A window that is open asks at once. [Set up a plugin that your team requires](use-plugins.md#set-up-a-plugin-that-your-team-requires) shows what they see.

They apply to everyone at once, also to a user whose own settings conflict with the base. Kiroshi keeps what a user chose, and uses it again when you lift the requirement or the lock. Send each member whole, with every plugin in it. A member that you leave out stays as it was, and `null` clears it. Kiroshi refuses a base that requires, locks or sets something the installed plugin does not have (`invalid_schema`).

`GET /api/plugins/<plugin-id>/people` with `Kiroshi-Api-Version: 1.3` lists each user with what is `missing`: settings by name and permissions, never a value. `unset` also names the settings of their own that you do not require.

### When a base conflicts with a user's settings

If a base update conflicts with a user's personal layers, Kiroshi keeps that user on their last valid revision and reports the exact conflicting layer, plugin, and setting. If a plugin upgrade refuses a value the user saved and no earlier settings of theirs are valid, only that plugin falls back to its team base entry, or turns off, and the user's other plugins keep their settings. Enabling a plugin in configuration grants no permission and assigns no target.

## 4. Replace a faulty version or remove a plugin

- **Versions only go forward:** there is no way back to an earlier version. When a new version is faulty, turn the plugin off or remove it until its author publishes a fixed one.
- **Removal:** choose **Versions** on the plugin's page, then **Remove**. `DELETE /api/plugins/<plugin-id>` removes a plugin from every place it runs. Kiroshi refuses while one of your own policies includes it (`plugin_in_policy`) or another installed plugin depends on it (`incompatible_upgrade`). Change that policy or remove the dependent first. Kiroshi also clears what you required, locked and set as owner settings for the plugin, and where it runs. When you add the plugin again, set these again. What people set, allowed and saved comes back, and so do the other values that you set for everyone.

## Verify the setup

Open **Advanced** and choose **Where plugins are assigned** (or query `GET /api/v1/assignment` and `GET /api/v1/availability`) to confirm each target lists the expected pinned plugin versions and active status.
