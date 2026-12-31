---
title: Upgrade, roll back, and recover
product: kiroshi
order: 5
---

# Upgrade, roll back, and recover

Updating keeps your plugins, their settings and what they saved, your servers and connections, and everyone's sign-in. Before you update a Controller, [make a backup](#back-up-before-you-update). To return to an earlier release, you need a backup from that release.

## Update from 0.6.1 to 0.7.0

Read this section before you update the Controller. The steps are the same from 0.6.0.

### What people notice

- **You sign in first.** When your team uses an identity provider, Kiroshi asks you to sign in before you see T3 Code. If you are signed in when the Controller updates, you stay signed in.
- **Then you finish what your team requires.** A required plugin that needs something from you asks for it before you go on. Plugins that only reminded you before now ask here too, once they are updated for 0.7.0. To work without Kiroshi, choose **View → Restore Bundled Frontend** in Desktop.
- **Nothing asks you to allow a plugin.** Every plugin that is on for you works, also one you never allowed. A plugin that is on can now also do what you once refused it. Turn it off if you do not want that. Your team's required plugins stay on.
- **What you hid stays hidden.** Turn it on again from the menu in the thread details or in **Settings → Plugins**. The block of plugins below the icons in the sidebar is gone.

### What owners notice

- **Adding or updating a plugin accepts what it uses for everyone.** Your choices of who uses it, your team's settings and what is locked stay. Which settings you required and whether Kiroshi reminded people no longer count, because each plugin now says when a person is ready. A plugin made for 0.6 cannot say so, and **People** shows everyone as ready.
- **Servers keep working while you update them one by one.** On a server that still has an Agent of 0.6, people can use every plugin that runs there. What plugins do there without a person does not run until the Agent is updated: what they start for a new thread, and shared jobs on that server. Kiroshi does not make up the runs it missed.
- **Servers that wait for approval still wait, and rejected ones stay out** until you [let them ask again](manage-agents.md).
- **Tools of 0.6 plugins are gone for coding agents.** Agents get tools again from a plugin version that [exports them](agent-tools.md). The rest of such a plugin works as before.

### What each person has to do

**Everyone**

1. When Kiroshi asks, sign in and fill in what it asks for.
2. Check **Settings → Plugins** and turn off optional plugins that you do not want.

**Service owners,** in this order:

1. **Git Identity on a server that binds threads as they are created:** if you set `KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER` for an Agent, remove it and restart that Agent. Git Identity 0.3.0 cannot do this under Kiroshi 0.7.0. While the variable is set, new threads of people who chose **on-thread-created** get no identity until someone binds them by hand. Without it, a thread gets the identity of the person who opens it. Bind threads that nobody opens by hand.
2. [Back up the Controller](#back-up-before-you-update), then update it as an [npm installation](#upgrade-an-npm-installation), a [container](#upgrade-a-container-deployment) or in a [Dev Container](devcontainer.md#update-kiroshi).
3. **Update the Agent on every server** soon after. Agents keep their approval and connections. For plugin tools and work without a person, the Agent also needs [access to the local T3 Code](agent-tools.md#on-the-server).
4. **Update the plugins last.** A version made for 0.7.0 cannot run on an Agent of 0.6. The page of the update names each server that has to follow first, and the installed version keeps running until then.
5. **Tidy up the 0.6 Codex adapter** if you used it: [remove what is left of it](#remove-the-06-codex-adapter). Kiroshi 0.7.0 starts with its settings still there, ignores them and names them once in its log at each start.

### Remove the 0.6 Codex adapter

Remove the command that runs `kiroshi mcp-adapter` from each provider's MCP configuration. Remove the `mcp-adapter` section of Kiroshi's YAML, its flags and `KIROSHI_MCP_ADAPTER_*` variables. Delete the old registration and thread credentials from the `kiroshi-codex-adapter` keychain service or the dedicated keychain file you configured. Once you have finished with 0.6, remove `adapters.json` and `thread-sessions.json` from the Controller store. Keep the files for people's sessions and server pairings.

Kiroshi no longer serves `POST /mcp` or accepts adapter or thread credentials. A 0.6 operation remains an operation. Its old `tool` declaration gives agents no tools. Upgrade the plugin to a version that [exports tools](agent-tools.md) and run the Agent with access to the local T3 Code installation. The Agent adds its own entry to T3 Code.

## Back up before you update

A backup from before the update is the only way back. Once 0.7.0 has started with a state directory, that directory is not promised to work with 0.6.1 again. In a trial, plugins stopped working there.

Stop Kiroshi first, so that the copy is complete. The state directory holds your signing key and credentials, so keep the backup as private as the directory itself.

- **npm:** copy the whole directory that `--state` names.

```sh
cp -a ~/.kiroshi/service ~/.kiroshi/service-0.6.1
```

- **Container:** copy the volume into a second one.

```sh
docker stop kiroshi
docker volume create kiroshi-state-0.6.1
docker run --rm -v kiroshi-state:/from:ro -v kiroshi-state-0.6.1:/to busybox cp -a /from/. /to/
```

- **Dev Container:** [stop the service](devcontainer.md#stop-and-restart-the-service) and copy `/var/lib/kiroshi` in the same way.

Agents need no backup. Credentials in OpenBao or Vault are not part of this one.

## Upgrade an npm installation

1. Stop the running Kiroshi process cleanly with `SIGTERM` so workers exit and journals close cleanly. On a Controller, [make the backup](#back-up-before-you-update) now.
2. Install the new pinned version with lifecycle scripts disabled:

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@<new-version>
```

3. Start Kiroshi again with the same `--state` directory and confirm the new version and retained `knownGood` build:

```sh
kiroshi status --state ~/.kiroshi/service
```

Replace `<new-version>` with the exact target release version.

## Upgrade a container deployment

Stop the running container cleanly, [make the backup](#back-up-before-you-update), remove it, and start the replacement container pinned to the new image tag with the same persistent volume mounted at `/var/lib/kiroshi`:

```sh
docker stop kiroshi
docker rm kiroshi
docker pull ghcr.io/wyrd-company/kiroshi:<new-version>
```

Start the replacement container with the same `-v kiroshi-state:/var/lib/kiroshi` mount and environment variables as described in [Deploy Kiroshi as a container](deploy-container.md).

## Roll back to the previous build or release

- **Reactivate the retained frontend build without reinstalling:** stop Kiroshi and start it with `--rollback`:

```sh
kiroshi serve --rollback --state ~/.kiroshi/service
```

- **Go back to the previous release with your backup:** stop Kiroshi and put the backup in place of the whole state directory. Do not copy it over the files there. Then start the previous release with it. Everything that people and plugins saved since the backup is lost. Agents that you already updated keep working with a Controller of 0.6.1.

```sh
mv ~/.kiroshi/service ~/.kiroshi/service-0.7.0
cp -a ~/.kiroshi/service-0.6.1 ~/.kiroshi/service
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@0.6.1
```

For a container, start the image of the previous release with the volume `kiroshi-state-0.6.1` at `/var/lib/kiroshi`.

## Recover a Desktop window

Choose **View → Restore Bundled Frontend** in T3 Code Desktop at any time to return immediately to Desktop's bundled frontend.

- **Kiroshi failed to start.** If the connection drops while Desktop loads Kiroshi, Desktop retries when it reconnects. If the startup files still fail to load, choose **Reload** once the connection is stable.
- **Service restarting:** open windows keep their current page and reload automatically once the service answers again with the same signing key.
- **Connection stalled behind a proxy or port forwarder:** on Linux with direct TCP delivery, Kiroshi detects stalled Desktop watch streams automatically; behind a proxy or Dev Container forwarder, if five network stalls exhaust Chromium's per-host connection limit, choose **View → Restore Bundled Frontend**, then re-select Kiroshi via **View → Use Custom Frontend…** after restarting Desktop.
- **Lost state directory (new signing key):** Desktop never adopts a new signing key automatically. Quit and reopen Desktop, choose **View → Use Custom Frontend…**, and verify the new `kiroshi fingerprint --state <dir>` before clicking **Trust and Use**.
