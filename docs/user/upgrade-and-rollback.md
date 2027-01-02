---
title: Upgrade, roll back, and recover
product: kiroshi
order: 5
---

# Upgrade, roll back, and recover

Updating keeps your plugins, their settings and what they saved, your servers and connections, and everyone's sign-in. A backup from before the update is the only way back.

## Update from 0.6.1 to 0.7.0

The steps are the same from 0.6.0. Read what changes, then follow [what each person has to do](#what-each-person-has-to-do).

### What people notice

- **You sign in first.** When your team uses an identity provider, Kiroshi asks you to sign in before you see T3 Code. If you are signed in when the Controller updates, you stay signed in.
- **Then you finish what your team requires.** A required plugin that needs something from you asks for it before you go on, once it is updated for 0.7.0. To work without Kiroshi, choose **Use the standard T3 Code** on either screen. If that fails, choose **View → Restore Bundled Frontend** in Desktop. On Windows and Linux, press **Alt** to see the menu.
- **Nothing asks you to allow a plugin.** Every plugin that is on for you works, also one you never allowed. A plugin that is on can now also do what you once refused it. Turn it off if you do not want that. Your team's required plugins stay on.
- **What you hid stays hidden.** Turn it on again from the menu in the thread details or in **Settings → Plugins**. The block of plugins below the icons in the sidebar is gone.

### What owners notice

- **Adding or updating a plugin accepts what it uses for everyone.** Your choices of who uses it, your team's settings and what is locked stay. Which settings you required no longer counts, because each plugin now says when a person is ready. A plugin made for 0.6 cannot say so. It asks nobody, and **People** shows only who uses it.
- **Servers keep working while you update them one by one.** On a server that still has an Agent of 0.6, people can use every plugin that runs there. What plugins do there without a person does not run until the Agent is updated: what they start for a new thread, and shared jobs on that server. Kiroshi does not make up the runs it missed.
- **Servers that wait for approval still wait, and rejected ones stay out** until you [let them ask again](manage-agents.md#let-a-rejected-server-ask-again).
- **Tools of 0.6 plugins are gone for coding agents.** Agents get tools again from a plugin version that [exports them](agent-tools.md). Threads that are already running need [a restart of their agent](use-plugins.md#use-new-tools-in-a-thread-that-is-already-running) to get them. The rest of such a plugin works as before.
- **Kiroshi 0.6.1 calls plugins made for 0.7.0 or later damaged.** Before you update the Controller, Kiroshi 0.6.1 offers a newer plugin version as an update and then fails with "This version cannot be installed. Its package is damaged, or its code does not start." The package is not damaged: it uses manifest fields or contract versions that 0.6.1 does not know. Your installed version keeps working; update Kiroshi first, then update the plugin.

### What each person has to do

**Everyone**

1. When Kiroshi asks, sign in and fill in what it asks for.
2. Check **Settings → Plugins** and turn off optional plugins that you do not want.

**Service owners,** in this order: the Controller, then all servers right after it, then the plugins. Do nothing that updates a Controller before its backup, also no rebuild of a Dev Container.

1. **Only if you set `KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER` for an Agent:** remove it and restart that Agent. If a Dev Container has to be rebuilt for that, first [keep the rebuild from updating Kiroshi](update-devcontainer.md#1-keep-a-rebuild-from-updating). Git Identity 0.3.0 cannot bind threads as they are created under Kiroshi 0.7.0. While the variable is set, new threads of people who chose **on-thread-created** get no identity until someone binds them by hand. Without it, a thread gets the identity of the person who opens it. Bind by hand any thread that nobody opens.
2. **Back up and update the Controller.** Follow the page for the way you run it:

   | You run the Controller | Page |
   | --- | --- |
   | With npm | [Update an npm installation](update-npm.md) |
   | In a container for yourself | [Update a personal container](update-container.md) |
   | In a container for a team, over HTTPS | [Update a shared container](update-shared-container.md) |
   | In a Dev Container | [Update a Controller in a Dev Container](update-devcontainer.md) |

3. **[Update the Agent on every server](manage-agents.md#update-an-agent)** soon after, one by one. **Servers** says which ones are still on 0.6.1. For coding agents to get plugin tools, and for plugins to read or change a thread without a person, an Agent also needs [access to the local T3 Code](manage-agents.md#let-plugins-work-without-a-person).
4. **Update the plugins last, and Git Identity on the same day.** Update Kiroshi before updating plugins: on 0.6.1, installing a plugin version made for 0.7.0 or later fails with a message calling its package damaged. With Git Identity 0.3.0, Kiroshi 0.7.0 asks a new person for nothing, and their first commit is refused. A version made for 0.7.0 cannot run on an Agent of 0.6. [The page of the update](manage-plugins-and-policies.md#update-a-plugin) names each server that has to follow first, and the installed version keeps running until then.
5. **Tidy up the 0.6 Codex adapter** if you used it: [remove what is left of it](#remove-the-06-codex-adapter). Kiroshi 0.7.0 starts with its settings still there, ignores them and names them once in its log at each start.

### Remove the 0.6 Codex adapter

Remove the command that runs `kiroshi mcp-adapter` from each provider's MCP configuration. Remove the `mcp-adapter` section of Kiroshi's YAML, its flags and `KIROSHI_MCP_ADAPTER_*` variables. Delete the old registration and thread credentials from the `kiroshi-codex-adapter` keychain service or the dedicated keychain file you configured. Once you have finished with 0.6, remove `adapters.json` and `thread-sessions.json` from `controller/` in the Controller's state directory. Keep the files for people's sessions and server pairings.

Kiroshi no longer serves `POST /mcp` or accepts adapter or thread credentials. A 0.6 operation remains an operation. Its old `tool` declaration gives agents no tools. Upgrade the plugin to a version that [exports tools](agent-tools.md) and run the Agent with access to the local T3 Code installation. The Agent adds its own entry to T3 Code.

## Go back

- **To the release before:** follow **Go back to 0.6.1** on the page for the way you run the Controller. It needs the backup, and every server that you updated has to go back too. A state directory that 0.7.0 has used is not promised to work with 0.6.1. In a trial, plugins stopped working there.
- **To the frontend build before, without another release:** stop Kiroshi and start it with `--rollback`:

```sh
kiroshi serve --rollback --state ~/.kiroshi/service
```

## Recover a Desktop window

Choose **View → Restore Bundled Frontend** in T3 Code Desktop at any time to return immediately to Desktop's bundled frontend.

- **The standard T3 Code opens, without Kiroshi:** you opened Desktop while the Controller was away. Once the Controller answers, quit Desktop and open it again.
- **Kiroshi failed to start.** If the connection drops while Desktop loads Kiroshi, Desktop retries when it reconnects. If the startup files still fail to load, choose **Reload** once the connection is stable.
- **Service restarting:** open windows keep their current page and reload automatically once the service answers again with the same signing key.
- **Connection stalled behind a proxy or port forwarder:** on Linux with direct TCP delivery, Kiroshi detects stalled Desktop watch streams automatically; behind a proxy or Dev Container forwarder, if five network stalls exhaust Chromium's per-host connection limit, choose **View → Restore Bundled Frontend**, then re-select Kiroshi via **View → Use Custom Frontend…** after restarting Desktop.
- **Lost state directory (new signing key):** Desktop never adopts a new signing key automatically. Quit and reopen Desktop, choose **View → Use Custom Frontend…**, and verify the new `kiroshi fingerprint --state <dir>` before clicking **Trust and Use**.
