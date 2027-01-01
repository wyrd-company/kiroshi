# Changelog

## 0.7.0

### Breaking

- Write your first plugin with a tutorial that ends in a working one: a row, a list in the side panel and a tool for coding agents, all for one thread. Every place, the ready-made parts and what makes a plugin look right are on one page, and the backend on another. The guides for people and for service owners are shorter, and what a program sends has a page of its own.

## 0.6.0

### Breaking

- Send a plugin's connection credential only while its installed version asks for one. A credential that you stored through the API for a connection declared without one is no longer sent, so a service that also answers without a credential treats these calls as nobody's. Plugin authors who want it used have to declare `"credential": true` for the connection. Until now a stored credential was also sent after an update of the plugin declared that the connection needs none, such as one that has Kiroshi sign the calls instead. A token that had been retired then stopped every call, and one that had not still went to a service with no use for it. What is stored stays, and is used again when a version asks for a credential. Connections that every plugin can call are sent their credential as before.

### Features

- Let a service outside Kiroshi check who began a plugin's call. With `signed` on a connection, the Controller states in each call whether a person, an agent, a job or a trigger began it, in which plugin and for whom, and signs the call with its signing key. The service reads the public key from `/api/v1/signing-key`, so you enter its address and no credential. With `personOnly` and `controllerOnly`, a connection refuses calls that no person began, or that did not run on the Controller all the way. A plugin declares the three in `kiroshi.connections` with backend contract `1.5`. For a connection that every plugin can call, `POST /api/connections` takes them too, with `onlyPlugin` to limit it to one plugin. The API is `1.4`. Connections without these work as before. **Check who began a call to your service** in the documentation has the code for the service's side.
- Let a plugin ask about a message before it is sent. The message stays in the message box, under the plugin's choices, until you choose, edit it or press Escape. A choice can send it with another model, also one of another provider. A message that waited never joins a turn that began meanwhile: it goes into the queue. A message for the turn in progress goes at once, with the choices beside the message box, and a thread that was stopped at a limit can show a plugin's choices in place of T3 Code's own notice. Kiroshi tells the plugin where a message goes and does not give it the message. Service owners read that before they add the plugin, and each person allows it for themselves. A plugin that is slow or fails keeps no message back for longer than two seconds. For plugin authors, version `1.3` of the frontend extension contract adds the extension point `message-check`, which needs the access `message.check`. **Check a message before it is sent** in the documentation builds a complete plugin.
- Open a plugin's page from T3 Code's own row of icons, and filter and group threads by what plugins say about them in T3 Code's own filter menu. The text entries for pages and the **Thread fields** block are gone. A page's icon is marked while it is open, and pressing it again returns to your last thread; pages that do not fit are in one menu. In the filter menu, each field has a section like the one for environments, one section groups by any of them, and you choose which one shows on each thread. A field filter applies together with a project filter, the counts of the shelves follow it, a chip below the search clears it, and your choices are kept. Filtering a number, and by a condition such as "contains", is gone. For plugin authors, version `1.3` of the frontend extension contract adds the `icon` of a `sidebar-page`, the `icon`, `singular` and `plural` of a `thread-field`, and `sink.setChoices` to change a field's choices while the window is open. A definition that declares `1.3` has to give them. Plugins written for an earlier version work as they are, with a general icon.

## 0.5.0

### Breaking

- Refuse a version of an installed plugin that comes from somewhere else than the plugin did, also under **Advanced**. A package on npm could replace a plugin of the same name that you had installed from a folder or another registry, although somebody else may own that name there. Kiroshi names both places. A package that a registry gives under another name than the package has itself is refused as well. To change where a plugin comes from, for example from a folder to npm once it is published, remove the plugin and add it again. Then set again what you required, locked and set for owners, and where it runs. What people set, allowed and saved comes back.
- Refuse a pasted credential when OpenBao or Vault lets Kiroshi only read. With a top-level `vault` connection, `POST /api/connections` with a `bearerToken` writes the credential there and not to a file of Kiroshi's own, so the request fails when the policy allows no write below `vault.write-path`. Give the policy that access, as **Keep credentials in OpenBao** in the documentation shows, or send a `credential` with the path and key of a secret that is there already. Credentials entered before keep working.

### Features

- See available plugin updates in the T3 Code sidebar and in **Settings → Plugins** when you’re signed in as a service owner. Choose **Review update** to open the update page in your browser. When the update finishes, the notice clears in every open T3 Code window.
- Keep the credentials that service owners enter in OpenBao or Vault. When the Controller has a top-level `vault` connection, it writes the credential of a connection to KV version 2 below `vault.write-path` (`--vault-write-path`, `KIROSHI_VAULT_WRITE_PATH`, default `kiroshi`) instead of a file of its own. An owner can also name the path and key of a secret that is there already. A credential that is replaced or deleted in OpenBao counts from the next call, without a restart, and Kiroshi never overwrites or deletes one that somebody else wrote. Give Kiroshi's policy write access to that path, as **Keep credentials in OpenBao** in the documentation shows. Credentials entered before stay where they are and keep working. A plugin can declare the services it calls in `kiroshi.connections`, and the credential of such a connection is used by that plugin alone. A connection that every plugin can call, and one of a plugin, cannot have the same name.
- Require a plugin when you add it or from its **People** tab. Choose which settings everyone must fill in and whether to remind them or put setup first. The table shows who has finished and the settings or permissions each person still needs.
- List, add and update the plugins of a GitHub organization. On **Add a plugin**, a service owner chooses **Add GitHub organization** and enters its name and a classic token with the scope `read:packages`. Its plugins then stand in the same list as those from npm, and an installed one gets its newer versions from there. Kiroshi tries a token before it keeps it, keeps it in OpenBao or Vault when the Controller is connected to one, and sends it to GitHub alone. When a source does not answer or a token stops working, the page names it and the others stay listed. A plugin on GitHub needs `kiroshi-plugin` among the `keywords` in its `package.json`, as on npm. In API `1.3`, `/api/plugin-sources` manages the organizations, and `GET /api/plugin-catalog` takes `source` to ask one source alone.

## 0.4.0

### Breaking

- Refuse a plugin version older than the pinned one on every request that trusts, pins or adds it, because a plugin can change its stored data when it updates and older code may not read the result. Going back to an earlier version was possible until now: when a new version is faulty, turn the plugin off or remove it until its author publishes a fixed one. The refusal is `incompatible_upgrade` and names the pinned version, which keeps running.

### Features

- Add a plugin on the Controller's page in one step. The page now opens on your plugins, with who uses each and whether it works. **Add plugin** lists the plugins published on npm with who published each and what proves where its code comes from, and one screen shows what a plugin can do and read before you add it, everywhere it can run or only where you choose. Each plugin has a page that follows it on every server, changes where it runs, removes it, and asks you when its code could read more than you allowed. Team settings, policies, bindings, Agents, layers and upgrades are under **Advanced**. The **Pin** buttons for older versions are gone.
- Review and approve waiting servers on Servers, including what each plugin can read there. Use People to see when someone last used Kiroshi and sign them out of Desktop and the Controller everywhere. Activity shows who made changes and what they approved. Advanced opens the existing configuration tools.
- See every plugin and what is wrong with it in one list in **Settings → Plugins**, with a page for each. Plugins that wait for you come first. A sentence under each name says what a plugin needs or which server it waits for, and one button opens its page, which asks once for everything the plugin has to be able to do and offers **Allow** or **Turn it off**. The page also holds the plugin's settings, with who chose each value and a way to undo your own change, what you allowed it, its version and every place it runs. A dot beside **Plugins** in Settings shows that a plugin waits for you. Outside Settings, only the line at the bottom of the sidebar speaks for Kiroshi: a widget or field that failed, or whose plugin cannot run, no longer leaves a message there. The plugin's page says why and tries a failed one again. A plugin whose part in T3 Code did not load says so in the list. Hidden widgets come back from **Account** in **Settings → Plugins**. `host.openSettings()` opens the calling plugin's own page.
- List the plugins published on npm with `GET /api/plugin-catalog`, and add one with one request, `POST /api/plugins/add`, both in API `1.2`. Adding trusts and pins a staged package, runs it in the places you choose, turns it on for everyone or leaves it off until a user turns it on, and approves its required permissions for you. Run a plugin everywhere it can run, also on Agents you approve later, and change where it runs with a `plugin.place` change. The list you confirm says what the plugin's code can read in each place, and confirming it is enough, also when one installation runs both the Controller and an Agent. Plugins with only a browser bundle can be placed like any other. Policies and bindings you made keep working.
- Sign in from T3 Code Desktop without a code: choose **Sign in** in the sidebar or in **Settings → Plugins**, sign in in your browser, and agree to open T3 Code. The window signs in where you left it, with the same thread and your unsent message, and you stay signed in for 30 days, also when you close Desktop. The code you typed into the browser before is gone. When the browser cannot open T3 Code or is on another computer, its page shows a code to type in **Settings → Plugins** instead. The first time, and when the account changes, T3 Code asks whether it is yours. After this update, everyone signs in once more in T3 Code. An existing sign-in on the Controller's page stays valid.
- Sign in on the Controller's page without a code: opening it takes you to your identity provider and brings you back signed in, to the page you asked for. A sign-in now lasts 30 days by default instead of 12 hours, and 12 hours at most on the Controller's page. Set `session-ttl` to keep a shorter time. A coding agent's thread session lasts 12 hours at most, also when `session-ttl` is longer. Service owners can list who has an account and sign a person out everywhere through the API.
- Apply a published team base to everyone at once instead of at their next sign-in, so a plugin turned on for the team is on for users who are signed in already. A user whose own settings conflict with it keeps their last valid configuration until they repair them.
- Plugins that run on your T3 Code server work without any setup. When you turn one on, or sign in while your team has one on for everyone, T3 Code connects Kiroshi to the server in the background. Before, each person had to make a pairing link by hand and send it to the Controller's API. The connection lets Kiroshi read your projects and threads there and act in them. It cannot open files or terminals, change the server's settings or manage access, which a link made by hand allows. **Settings → Sharing & access** in T3 Code lists it as **Kiroshi** with your name, and **Revoke** ends it until you turn such a plugin on again. When a server cannot be connected, the plugin's page says why and what helps. A connection that you made by hand through a server's Agent stays as it is. One that you made directly with the Controller is replaced by a connection through the Agent, once a plugin of yours runs on that server.

## 0.3.2

### Features

- Let plugins act in T3 Code from their own controls, in frontend extension contract `1.2`: read the unsent message, open their own right panel tab, open a project file at a line, show a notification, and start a new thread with a prompt for the user to send. Starting a thread never sends the message or replaces text the user wrote.
- Let plugins keep data that all their users share, with the `shared.list`, `shared.read`, `shared.write` and `shared.delete` host operations in backend contract `1.2` and Agent protocol `1.3`. Users approve reading and changing shared data separately from private data, Kiroshi records who made each change, and a change to an entry someone else has edited is refused instead of overwriting it. Update Agents to run plugins that use shared data there; other plugins keep working on earlier Agents.
- Let plugins put text at the cursor of the message box with `host.insertComposerText(text, { thread })`, in frontend extension contract `1.2`. The call never sends the message or removes selected text, and refuses when the message box shows another thread, is hidden or takes no text. Plugins written for contract `1.0` and `1.1` keep working.
- Let plugins add a button to the message box that opens their own popup, with the `composer-button` extension point in frontend extension contract `1.2`. When space is short, buttons move into a Kiroshi menu before T3 Code's own controls give way. It works in the main view, popped-out windows, side chats and new threads.

## 0.3.1

### Features

- Refresh Kiroshi for upstream T3 Code v0.1.18 and Node.js 26.15.1. Rebuilds the signed custom frontend against T3 Code v0.1.18 so T3 Code Desktop v0.1.18 loads Kiroshi without triggering the version-mismatch recovery page, updates the `@wyrd-company/kiroshi` npm package `engines.node` requirement and `ghcr.io/wyrd-company/kiroshi` container base image to Node.js 26.15.1, and updates the getting-started and container deployment guides.

## 0.3.0

### Breaking

- Remove Agent enrollment codes so requesting enrollment and owner approval is the only way to add an Agent. Remove the POST /api/agents/enrollment-codes endpoint, the enrollment-code form on /controller, enrollment-codes.json, the agent.enroll-code configuration setting (along with --agent-enroll-code-* flags and KIROSHI_AGENT_ENROLL_CODE_* variables), and the code field of the Agent enroll message. Remove any agent.enroll-code entries from config.yml and --agent-enroll-code-* flags before upgrading; startup now fails on leftover YAML or CLI code settings. Already-enrolled Agents keep working without re-enrolling, and unenrolled Controllers or Agents older than 0.2.1 can no longer enroll with 0.3.0.

## 0.2.3

### Features

- The Dev Container Feature now runs Kiroshi as an s6-overlay service, and `kiroshi-update` installs a new version in the running container without a rebuild. An Agent keeps its identity, approval, and state across updates and rebuilds. The Feature installs the latest Kiroshi unless you set `version`, listens on loopback unless you set `host`, and gains `serviceUser` and `dnsName`. It now needs a Debian or Ubuntu image with s6-overlay 3 and `"overrideCommand": false`. The `readyTimeoutMs` and `maxRestarts` options and the scripts in `/usr/local/share/kiroshi` are gone, and `kiroshi-service` now starts the service; use `kiroshi` for commands. Write `owners` and `pairingOrigins` as comma-separated lists, because the Dev Container CLI removes the quotes from a JSON array. Options that Kiroshi would refuse now fail the build. See the Dev Container guide.

## 0.2.2

### Fixes

- The Agent guide now names 0.2.1 as the first Controller version that accepts enrollment without a code.

## 0.2.1

### Features

- Agents now request enrollment themselves: start an Agent with only the Controller's address and its T3 Code server, compare the fingerprint on the Controller's Agents & Tags page, and approve it. No enrollment code is needed, though codes still work, and no state directory: a standalone Agent keeps its state in `~/.local/state/kiroshi/agent` unless you choose another. A combined installation's local Agent requests enrollment the same way. This adds Agent protocol 1.2, so an Agent enrolling with an older Controller still needs a code.

## 0.2.0

### Breaking

- Adopt the Application Configuration standard with layered YAML configuration files, native OpenBao/Vault and credential-helper secret sources, `kiroshi config validate` and `kiroshi config show` commands, unified schema-derived CLI flags and environment variables (removing literal secret CLI flags), aligned container and Dev Container packaging, and updated CLI and configuration user documentation.
- Add Settings → Plugins to Desktop: sign in to Kiroshi, turn plugins on, approve their permissions and change their settings in one place, replacing the sign-in controls under Settings → About → Legal. Plugin packages declare settings under `kiroshi.configuration`, which team base schemas can tighten, and Kiroshi renders a control for each one. Plugins can add their own panel with the `settings-section` extension point (frontend contract 1.1), and backends read their user's settings with the `config.read` host operation (backend contract and Agent protocol 1.1). API 1.1 adds `configuration` events, and the user documentation gains guides for using plugins and adding settings to one.

### Features

- Extend Kiroshi plugin settings and backend invocation ergonomics ahead of 0.2.0: support `manages` on `settings-section` to hide generic controls for custom-rendered keys with automatic fallback, include human-readable Agent/server `label`s on targets, add `host.openSettings()`, `host.getSettings()`, and `host.onSettingsChange()` across frontend contributions, pass resolved `target` and verified `thread` into backend worker `invoke(message)`, and add server-side `thread.created` backend triggers under `kiroshi.backend.triggers`.

## 0.1.1

### Fixes

- Update Intentional Release to 0.4.1 (256 MB Verdaccio smoke-test limit) and disable inline BuildKit provenance on container image builds so GHCR pushes cleanly alongside GitHub OCI provenance attestations.

## 0.1.0

### Breaking

- Initial public Kiroshi release: signed T3 Code Desktop custom frontend derived from upstream v0.1.17, Controller and Agent service modes, policy-bound plugins and MCP tool surface, npm/GHCR/Dev Container Feature distribution, and wyrd.foo user documentation.
