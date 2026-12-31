---
title: Upgrade, roll back, and recover
product: kiroshi
order: 5
---

# Upgrade, roll back, and recover

Every Kiroshi release bundles its verified base Kiroshi frontend build and retains the previous active build as `knownGood` inside the service state directory. Upgrading preserves your ML-DSA-44 signing key, Agent Ed25519 keys, pairings, layered settings, installed plugin pins, and per-user state.

## Retire the 0.6 Codex adapter

Before starting 0.7, remove the command that runs `kiroshi mcp-adapter` from each provider's MCP configuration. Remove the `mcp-adapter` section of Kiroshi's YAML, its flags and `KIROSHI_MCP_ADAPTER_*` variables. Delete the old registration and thread credentials from the `kiroshi-codex-adapter` keychain service or the dedicated keychain file you configured. Once you have finished with 0.6, remove `adapters.json` and `thread-sessions.json` from the Controller store. Keep the files for people's sessions and server pairings.

Kiroshi no longer serves `POST /mcp` or accepts adapter or thread credentials. A 0.6 operation remains an operation. Its old `tool` declaration gives agents no tools. Upgrade the plugin to a version that [exports tools](agent-tools.md) and run the Agent with access to the local T3 Code installation. The Agent adds its own entry to T3 Code.

## Upgrade an npm installation

1. Stop the running Kiroshi process cleanly with `SIGTERM` so workers exit and journals close cleanly.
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

Stop the running container cleanly, remove it, and start the replacement container pinned to the new image tag with the same persistent volume mounted at `/var/lib/kiroshi`:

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

- **Reinstall the previous npm release:** stop Kiroshi, run `npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@<previous-version>`, and restart with the same `--state` directory.

## Recover a Desktop window

Choose **View → Restore Bundled Frontend** in T3 Code Desktop at any time to return immediately to Desktop's bundled frontend.

- **Kiroshi failed to start.** If the connection drops while Desktop loads Kiroshi, Desktop retries when it reconnects. If the startup files still fail to load, choose **Reload** once the connection is stable.
- **Service restarting:** open windows keep their current page and reload automatically once the service answers again with the same signing key.
- **Connection stalled behind a proxy or port forwarder:** on Linux with direct TCP delivery, Kiroshi detects stalled Desktop watch streams automatically; behind a proxy or Dev Container forwarder, if five network stalls exhaust Chromium's per-host connection limit, choose **View → Restore Bundled Frontend**, then re-select Kiroshi via **View → Use Custom Frontend…** after restarting Desktop.
- **Lost state directory (new signing key):** Desktop never adopts a new signing key automatically. Quit and reopen Desktop, choose **View → Use Custom Frontend…**, and verify the new `kiroshi fingerprint --state <dir>` before clicking **Trust and Use**.
