# Kiroshi Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`)

This page is for maintainers of the Feature. [Run Kiroshi in a Dev Container](../user/devcontainer.md) covers its use, and the [Feature README](../../packaging/devcontainer-feature/src/kiroshi/README.md) lists its options.

The Feature follows the conventions in the [devcontainers repository's AGENTS.md](https://github.com/wyrd-company/devcontainers/blob/main/AGENTS.md). [Run the Dev Container Feature under s6-overlay](../decisions/devcontainer-feature-under-s6.yml) records why, and lists every departure from them.

## What the installer sets up

| Path | Purpose |
| --- | --- |
| `~/.local/share/kiroshi/versions/<version>` | One npm installation per version, owned by the service user, with a `node` link to its runtime |
| `~/.local/share/kiroshi/current` | Link to the selected version |
| `~/.local/share/kiroshi/known-good` | Link to the last version that stayed running, or until one has, to the first version that was replaced, which `kiroshi-update` names as the one to go back to |
| `~/.local/share/kiroshi/node/<version>` | Private Node.js, downloaded only when the container's own is too old or has no working npm |
| `/usr/local/bin/kiroshi` | Runs the selected version |
| `/usr/local/bin/kiroshi-service` | Starts the service in the foreground |
| `/usr/local/bin/kiroshi-update` | Installs and selects a version; the installer uses it too |
| `/usr/local/lib/kiroshi/config.env` | Settings the two commands above read |
| `/etc/kiroshi/config.yml` | The Feature's options, as Kiroshi's system configuration layer |
| `/etc/s6-overlay/s6-rc.d/kiroshi` | The s6 service, which waits for `ansible-setup` when that exists |
| `/etc/sudoers.d/kiroshi` | Lets the service user restart this one service and read whether it should run, and nothing else; the installer adds `sudo` when the image has none |
| `/var/lib/kiroshi` | State, on the declared volume |

`kiroshi-update` installs into a new directory and switches the link last, so a release that fails to install leaves the selected and running version alone. A release that installs but does not stay running remains selected: the command exits with an error that names the last version that stayed running, and `kiroshi-update <that version>` restores it. That version stays installed until another one has worked. It reads the Node.js version a release needs from the package, so a release that needs a newer one can still be installed without a rebuild.

## Release a change

The Feature is its own release unit, `kiroshi-feature`, with its own version and [changelog](../../packaging/devcontainer-feature/src/kiroshi/CHANGELOG.md). Add an intent for every change its users notice:

```sh
intentional add --release-unit kiroshi-feature:patch --message "Describe the user-visible change."
```

A Kiroshi release does not need a Feature release, because the Feature installs the latest Kiroshi. The [release runbook](release-runbook.md) describes both. Feature 0.2.2 and earlier were released with Kiroshi, so [Kiroshi's changelog](../../CHANGELOG.md) covers them.

## Verify a change

Run `node scripts/packaging/verify-devcontainer-feature.mjs` with Docker available. Its four parts run at the same time; name one (`install`, `cli`, `combined`, or `agent`) to run it alone. The `cli` part builds the user guide's combined-mode example with the [Dev Container CLI](https://github.com/devcontainers/cli), which it downloads from npm. Each image it builds must pass `scripts/packaging/check-sudo-no-all.sh`, a copy of the same check in the devcontainers repository.

## Signed-frontend stall recovery note

Dev Container port forwarding (VS Code / Dev Containers CLI / SSH / Docker Desktop) terminates TCP at the host forwarder before opening a separate connection into the Linux container. Only a direct Linux TCP path without an intermediary forwarder enables kernel send-queue stall detection; behind a Dev Container forwarder, only service-side heartbeat pauses are detected automatically, and Desktop users recover via **View → Restore Bundled Frontend** if five network stalls exhaust Chromium's per-host connection limit. See [Recover a window](../../packages/service/README.md#recover-a-window).
