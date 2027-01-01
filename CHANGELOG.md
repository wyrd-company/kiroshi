# Changelog

## 0.7.0

### Breaking

- Update from 0.6.1 and keep your plugins, their settings and what they saved.
  
  **What you notice.** When your team uses an identity provider, you sign in before you see T3 Code. Then each required plugin that needs something from you asks for it. If you are signed in when the Controller updates, you stay signed in. **Use the standard T3 Code** on either screen lets you work without Kiroshi. No screen asks you to allow a plugin. Those that are on for you work, also if you never allowed them, and can now also do what you once refused them. What you hid stays hidden, and the block of plugins below the sidebar's icons is gone.
  
  **What owners notice.** The servers follow soon after the Controller, one by one, and people keep using the plugins there. What plugins do without a person, such as for a new thread, does not run on a server until its Agent is updated. Coding agents lose the tools of plugins made for 0.6 until the plugin exports them. Every way back needs a backup from before the update.
  
  **What to do.** Everyone signs in, fills in what a required plugin asks for, and turns off optional plugins they do not want. Service owners first remove `KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER` from Agents that have it. Then they back up the Controller before anything updates it, also before a rebuild of a Dev Container, update the Controller, update the Agent on every server, and update the plugins last. Kiroshi ignores the settings of the 0.6 Codex adapter and names them in its log, so remove them when it suits you. **Upgrade, roll back, and recover** in the documentation has the commands for each way of running Kiroshi.
- Each plugin decides when your setup is complete. The Controller checks your changes before saving them, even for plugins that run only on servers. If the plugin stops answering, you keep your last saved settings and anyone who was ready stays ready. Owners choose who uses the plugin. Earlier field lists and reminder choices no longer apply.
- Adding or updating a plugin accepts what it declares for everyone who uses it. Owners choose Required, On by default or Optional. Personal switches and settings survive the upgrade from 0.6.1. A plugin that is on for everyone now works for you even if you never allowed it. If you refused an optional permission for a plugin that is still on, it can now use that permission. You can turn off any plugin except a required one, or return to the bundled T3 Code frontend.
  
  Plugin authors list host capabilities in `kiroshi.uses` with backend contract `1.6`. Older packages keep working with the combined list of required and optional access. The API no longer accepts requests to grant or revoke permissions. Both return HTTP 410.
- When your team uses an identity provider, sign in and finish setting up required plugins before using Kiroshi. The setup asks only for what a plugin says is missing. This includes plugins that used to show a reminder. If your session ends while you work, turns and terminals keep running and your unsent message waits for you. Choose **Use the standard T3 Code** on either screen to work without Kiroshi.
- Things in a thread now belong to the thread. What a plugin keeps for a thread is there for everyone who opens it, whoever or whatever added it, and a plugin can keep data for the whole team the same way. Plugin authors name the owner of each value in `state.read` and `state.write`, with `backendContract` `1.6`. Each value has a revision, so that of two who write at the same time, one is told instead of losing the other's change. Data that a plugin kept for a person before stays theirs and stays where it is.
  
  A plugin's trigger runs once for a new thread instead of once for each person who uses the server, also when the Controller restarts, and it waits up to ten minutes for an Agent that is away for a moment. A shared job is the team's, so any service owner can change it. Neither needs a person who turned the plugin on. They get the team's settings, and no person's settings or data. Update the Agents soon after the Controller, one by one. On an Agent from before 0.7.0, triggers and shared jobs do not run.

### Features

- A plugin's view can show a change as soon as anybody makes it: another person, another window, a coding agent, a job or a trigger. `host.onDataChange` tells it to read again, and also after the connection was away. It never carries the data. List operations that only read in `kiroshi.backend.sharedReads`, and one run answers everybody who asks the same at the same time.
  
  A coding agent that calls a plugin's tool with wrong arguments reads which ones, so it can try again. A tool can end a call with its own words through `fail`.
  
  A plugin of contract `1.6` can read a thread without its messages with `thread.read` and `only: "thread"`. A long thread could not be read at all before.
- Let a plugin ask for the email address that a person signs in with. An owner can then name people in a plugin's settings, and the plugin finds out who is who without believing what somebody types. The plugin learns the address of the person who uses it and of nobody else. It learns none when the sign-in provider says that it did not verify the address, when two people sign in with the same one, while the person is not signed in, such as in a job, and until a person has signed in once with this version. Before they add such a plugin, owners read **See the email address that a person signs in with, when they use the plugin**. For plugin authors, `account.read` is a host operation of `backendContract` `1.6`.

### Fixes

- The log says why a plugin's backend failed. When a backend throws, ends early, does not load or is stopped, the Controller or the Agent that ran it writes one `plugin-failed` line with the operation and the last lines of the backend's error output. The caller still reads none of it. One plugin gets at most five such lines a minute.
  
  A call to a plugin on a server now ends with the same code as one on the Controller, in the Controller's own words, also when the backend ran out of time or memory there. Some of those ends read as a reply that breaks the contract.
- The Controller shows which services learn who uses a plugin and which calls they accept. Open a plugin or expand a server by pressing its row. A server waiting for its first plugin says **Ready for plugins**, and an unchanged People table keeps your text selection.
- A plugin from a folder or another registry is added on the same page as one from the list. The owner sees what it uses and chooses who has it and where it runs, and the plugin works when it is added. A newer version from there goes through the update page. When its code does not start, the page points at the Controller's log.
  
  While you work on a plugin, you can install the same version from its folder again. Kiroshi counts these installs, such as `1.0.0+2`. The new content runs on the Controller and on servers, and open windows take it up.
- What you hid stays hidden when T3 Code starts while the Controller is away. When Kiroshi has no identity provider, **Settings → Plugins** no longer offers a sign-in that cannot work.
- When a plugin's backend fails on a T3 Code server, the plugin's window code gets the error `backend_failed`, as it does for a backend on the Controller. It used to get `invalid_reply`.
- When you add or update a plugin with tools, the Controller tells you how to give open threads the new tools. Agents learn when a tool is gone. If the Controller goes offline, plugin panels say what they are waiting for and recover when it returns.
  
  If the Agent runs out of disk space while installing a plugin, it tries again every 30 seconds. Servers only warn about missing local access when a plugin there offers tools. Activity leaves out empty lock lists and repeated warnings, and an update lists the servers that gain the plugin together.
- When a plugin cannot start or takes too long to answer, Kiroshi still lists your plugins and checks the others. Anyone who finished setup stays ready. Once the plugin recovers, choose **Try again** to finish without restarting the Controller.
- A full disk no longer ends the Controller. The log says what was not stored, and everything goes on once there is room.
  
  **Everywhere it can run** now includes a server that begins to fit later, such as after its update. The plugin runs there without another review. A server that you chose yourself still waits for one.
  
  A plugin that an owner turns off loses its button in the message box at once. **Use the standard T3 Code** no longer opens an empty window from a page about plugins. Under **Where it shows**, each switch has a name of its own.
  
  On the Controller, **Servers** says which server is still on an older Kiroshi. Updating a plugin and approving a server say once what the code can do. **People** no longer says **Finished** for a plugin that cannot tell Kiroshi who is ready. The page after signing in names what you see in T3 Code.
- Plugins work in every thread that T3 Code makes. Kiroshi judged the form of T3 Code's IDs, so a plugin could fail in a thread that another agent had started, or in a kind of thread that a later T3 Code adds. It now passes the ID of a server or a thread on as it is, and one server with an unusual name no longer keeps the window from its plugins. Update the Agents soon after the Controller, one by one. An Agent from before 0.7.0 still accepts only the forms it knows.

## 0.6.1

### Fixes

- Fix Git Identity reads and bindings for delegated T3 Code threads. The Kiroshi frontend used by Desktop, the Controller, and the Agent all need this release for delegated IDs, and ordinary threads still work during a rolling upgrade.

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

- Learn of a new plugin version and install it on the Controller's page. Kiroshi looks on npm for newer versions of your plugins, and the start page and the plugin's page say when one is there. Before you update, one page shows what is new, which permissions change and who is asked for them, and what the new code can read. When a server cannot run the new version, the page names it and offers to update everywhere else. When the new version does not accept some of your team settings, you correct them on the same page. Only service owners are told, and there is no way back to the version before.
- Set up a plugin that your team requires, when T3 Code asks for it. The question says what the plugin is for and what it needs. One form takes your details, starting with the name and email from your sign-in, and shows what the plugin will be able to do. **Allow and finish** saves your details before it allows anything. They are there on every computer you sign in from. T3 Code asks once on each computer and again when your team requires more. Until you have finished, a line in the sidebar and **Set up needed** in **Settings → Plugins** lead to the form. What a service owner changes reaches an open window at once, and your thread and an unsent message stay as they are.
- Finish the setup of a plugin before anything else in T3 Code, when a service owner put it there. A screen covers the window, and every thread in its own window, until you have signed in and filled in what your team asks for. It can come while you work, and everything beneath it goes on: turns and terminals run, unsent messages stay, and approvals wait. After that you are where you were. When you cannot finish, **Restore Bundled Frontend** opens T3 Code without Kiroshi, and when Kiroshi does not answer, **Go on without it** lets you work until it does. Service owners get a link to the page where they change it. The bundled frontend, the mobile app and other clients never show the screen.
- See what a plugin still needs on a server. Some plugins need something there that Kiroshi cannot do, such as a program in front of `git`. Such a plugin can now say so: its page shows **One step left** beside the server, with the command to copy and a button that checks again once you ran it. Kiroshi never runs the command. When the plugin gives no usable answer within 10 seconds, the page says so and the plugin keeps running. Plugin authors name an operation of their backend as `check` in backend contract `1.4`, which Kiroshi alone runs, for no user and without any of the host operations. In API `1.3`, `GET /api/plugins` gives service owners the answers as `checks`, and `POST /api/plugins/<plugin-id>/check` asks one server again.
- Set up plugin preferences in T3 Code Settings with multiline inputs, email and address fields, paired entries, and groups of fields. Save suggested details from your sign-in when you are ready, see values your team locked, and correct refused values beside the setting.
- Decide through the API what holds for everyone who uses a plugin. `POST /api/configuration/base` takes `required`, which turns a plugin on for everyone and names the settings that each user has to fill in, `locked`, the settings that only the team sets, and `owner`, the values of settings that only service owners see. What a user chose comes back when you lift a requirement or a lock. In API `1.3`, `POST /api/plugins/add` also adds a plugin as `required`, and `GET /api/plugins/<plugin-id>/people` lists what each user still has to do. Plugins declare the settings of each user and of owners alone in backend contract `1.4`, and read the values of both with `config.read`. Removing a plugin clears what you required, locked and set for owners.
- See available plugin updates in the T3 Code sidebar and in **Settings → Plugins** when you’re signed in as a service owner. Choose **Review update** to open the update page in your browser. When the update finishes, the notice clears in every open T3 Code window.
- Keep the credentials that service owners enter in OpenBao or Vault. When the Controller has a top-level `vault` connection, it writes the credential of a connection to KV version 2 below `vault.write-path` (`--vault-write-path`, `KIROSHI_VAULT_WRITE_PATH`, default `kiroshi`) instead of a file of its own. An owner can also name the path and key of a secret that is there already. A credential that is replaced or deleted in OpenBao counts from the next call, without a restart, and Kiroshi never overwrites or deletes one that somebody else wrote. Give Kiroshi's policy write access to that path, as **Keep credentials in OpenBao** in the documentation shows. Credentials entered before stay where they are and keep working. A plugin can declare the services it calls in `kiroshi.connections`, and the credential of such a connection is used by that plugin alone. A connection that every plugin can call, and one of a plugin, cannot have the same name.
- Require a plugin when you add it or from its **People** tab. Choose which settings everyone must fill in and whether to remind them or put setup first. The table shows who has finished and the settings or permissions each person still needs.
- List, add and update the plugins of a GitHub organization. On **Add a plugin**, a service owner chooses **Add GitHub organization** and enters its name and a classic token with the scope `read:packages`. Its plugins then stand in the same list as those from npm, and an installed one gets its newer versions from there. Kiroshi tries a token before it keeps it, keeps it in OpenBao or Vault when the Controller is connected to one, and sends it to GitHub alone. When a source does not answer or a token stops working, the page names it and the others stay listed. A plugin on GitHub needs `kiroshi-plugin` among the `keywords` in its `package.json`, as on npm. In API `1.3`, `/api/plugin-sources` manages the organizations, and `GET /api/plugin-catalog` takes `source` to ask one source alone.
- Set a plugin's values for everyone in a form on the Controller's page. A plugin's page has a **Settings** view with a control for each kind of setting: you set what only service owners see, what users start with, and whether they can change it, and nothing of it needs the team settings as a file. When two owners save at once, the second keeps their edits, sees the newer values and saves again. The same view asks for the address and the credential of each service that a plugin calls. An owner who saves an address allows Kiroshi to call it for that connection, on a shared Controller too, so it needs no place in `pairing-origins` and no restart. A connection that was saved earlier works again too when its address has since been taken out of `pairing-origins`: remove the connection to end it.

### Fixes

- Adding or removing a plugin either happens whole or not at all. When the disk did not take a save in the middle, or the Controller stopped there, a plugin could be left installed without its permissions, settings or places until you sent the request again or started Kiroshi again. Now everything stays as it was, and you try again.
- Know what you allow when a plugin asks to run other plugins without naming one. T3 Code and the Controller's page say **Run any plugin you use** for it. A plugin that names the one it runs still says **Run another plugin** with that name.
- Edit a plugin setting that is a list of switches in T3 Code as a list of **On** and **Off**, as on the Controller's page. Until now, T3 Code showed it as JSON.
- Find Plugins in T3 Code Settings by searching for **plugins**, **kiroshi**, or the title of an installed plugin. A plugin title takes you straight to its settings.
- Refuse to pin or trust a plugin version under **Advanced** that would take the plugin off a server, when the version is meant for the Controller alone. Kiroshi names the servers, and you choose where the plugin runs first. Until now, the plugin stopped there without a word.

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

### Fixes

- Show Kiroshi without the unofficial label in the header or the attribution disclaimer on loading and startup recovery screens. Attribution remains in Settings → About → Legal and the bundled NOTICE.txt.
- Plugin calls and background jobs that finished are no longer sometimes reported as failed with "The plugin backend failed during execution."

## 0.3.1

### Features

- Refresh Kiroshi for upstream T3 Code v0.1.18 and Node.js 26.15.1. Rebuilds the signed custom frontend against T3 Code v0.1.18 so T3 Code Desktop v0.1.18 loads Kiroshi without triggering the version-mismatch recovery page, updates the `@wyrd-company/kiroshi` npm package `engines.node` requirement and `ghcr.io/wyrd-company/kiroshi` container base image to Node.js 26.15.1, and updates the getting-started and container deployment guides.

## 0.3.0

### Breaking

- Remove Agent enrollment codes so requesting enrollment and owner approval is the only way to add an Agent. Remove the POST /api/agents/enrollment-codes endpoint, the enrollment-code form on /controller, enrollment-codes.json, the agent.enroll-code configuration setting (along with --agent-enroll-code-* flags and KIROSHI_AGENT_ENROLL_CODE_* variables), and the code field of the Agent enroll message. Remove any agent.enroll-code entries from config.yml and --agent-enroll-code-* flags before upgrading; startup now fails on leftover YAML or CLI code settings. Already-enrolled Agents keep working without re-enrolling, and unenrolled Controllers or Agents older than 0.2.1 can no longer enroll with 0.3.0.

## 0.2.2

### Features

- The Dev Container Feature now runs Kiroshi as an s6-overlay service, and `kiroshi-update` installs a new version in the running container without a rebuild. An Agent keeps its identity, approval, and state across updates and rebuilds. The Feature installs the latest Kiroshi unless you set `version`, listens on loopback unless you set `host`, and gains `serviceUser` and `dnsName`. It now needs a Debian or Ubuntu image with s6-overlay 3 and `"overrideCommand": false`. The `readyTimeoutMs` and `maxRestarts` options and the scripts in `/usr/local/share/kiroshi` are gone, and `kiroshi-service` now starts the service; use `kiroshi` for commands. Write `owners` and `pairingOrigins` as comma-separated lists, because the Dev Container CLI removes the quotes from a JSON array. Options that Kiroshi would refuse now fail the build. See the Dev Container guide.

## 0.2.1

### Features

- Agents now request enrollment themselves: start an Agent with only the Controller's address and its T3 Code server, compare the fingerprint on the Controller's Agents & Tags page, and approve it. No enrollment code is needed, though codes still work, and no state directory: a standalone Agent keeps its state in `~/.local/state/kiroshi/agent` unless you choose another. A combined installation's local Agent requests enrollment the same way. This adds Agent protocol 1.2, so an Agent enrolling with an older Controller still needs a code.

## 0.2.0

### Breaking

- Adopt the Application Configuration standard with layered YAML configuration files, native OpenBao/Vault and credential-helper secret sources, `kiroshi config validate` and `kiroshi config show` commands, unified schema-derived CLI flags and environment variables (removing literal secret CLI flags), aligned container and Dev Container packaging, and updated CLI and configuration user documentation.
- Add Settings → Plugins to Desktop: sign in to Kiroshi, turn plugins on, approve their permissions and change their settings in one place, replacing the sign-in controls under Settings → About → Legal. Plugin packages declare settings under `kiroshi.configuration`, which team base schemas can tighten, and Kiroshi renders a control for each one. Plugins can add their own panel with the `settings-section` extension point (frontend contract 1.1), and backends read their user's settings with the `config.read` host operation (backend contract and Agent protocol 1.1). API 1.1 adds `configuration` events, and the user documentation gains guides for using plugins and adding settings to one.

### Features

- Extend Kiroshi plugin settings and backend invocation ergonomics ahead of 0.2.0: support `manages` on `settings-section` to hide generic controls for custom-rendered keys with automatic fallback, include human-readable Agent/server `label`s on targets, add `host.openSettings()`, `host.getSettings()`, and `host.onSettingsChange()` across frontend contributions, pass resolved `target` and verified `thread` into backend worker `invoke(message)`, and add server-side `thread.created` backend triggers under `kiroshi.backend.triggers`.

### Fixes

- Disable Vite source maps in the derived web frontend build and forbid frontend .map files in npm tarballs, shrinking the @wyrd-company/kiroshi package from 108.7 MB (2,129 files) to 78.7 MB (1,207 files).
- Prevent the /controller page from silently discarding personal-layer edits, open layer-editor text, or Team Base edits made while a save or publish request is in flight.

## 0.1.1

### Fixes

- Update Intentional Release to 0.4.1 (256 MB Verdaccio smoke-test limit) and disable inline BuildKit provenance on container image builds so GHCR pushes cleanly alongside GitHub OCI provenance attestations.

## 0.1.0

### Breaking

- Initial public Kiroshi release: signed T3 Code Desktop custom frontend derived from upstream v0.1.17, Controller and Agent service modes, policy-bound plugins and MCP tool surface, npm/GHCR/Dev Container Feature distribution, and wyrd.foo user documentation.
