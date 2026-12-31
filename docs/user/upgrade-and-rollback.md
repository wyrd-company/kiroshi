---
title: Upgrade, roll back, and recover
product: kiroshi
order: 5
---

# Upgrade, roll back, and recover

Every Kiroshi release bundles its verified base Kiroshi frontend build and retains the previous active build as `knownGood` inside the service state directory. Upgrading preserves your ML-DSA-44 signing key, Agent Ed25519 keys, pairings, layered settings, installed plugin pins, and per-user state.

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
