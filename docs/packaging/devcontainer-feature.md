# Kiroshi Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`)

This page is for maintainers of the Feature. [Run Kiroshi in a Dev Container](../user/devcontainer.md) covers its use, and the [Feature README](../../packaging/devcontainer-feature/src/kiroshi/README.md) lists its options.

The Feature follows the conventions in the [devcontainers repository's AGENTS.md](https://github.com/wyrd-company/devcontainers/blob/main/AGENTS.md). [Run the Dev Container Feature under s6-overlay](../decisions/devcontainer-feature-under-s6.yml) records why, and where it departs from them.

## What the installer sets up

| Path | Purpose |
| --- | --- |
| `~/.local/share/kiroshi/versions/<version>` | One npm installation per version, owned by the service user, with a `node` link to its runtime |
| `~/.local/share/kiroshi/current` | Link to the selected version |
| `~/.local/share/kiroshi/node/<version>` | Private Node.js, downloaded only when the container's own is too old |
| `/usr/local/bin/kiroshi` | Runs the selected version |
| `/usr/local/bin/kiroshi-service` | Starts the service in the foreground |
| `/usr/local/bin/kiroshi-update` | Installs and selects a version; the installer uses it too |
| `/usr/local/lib/kiroshi/config.env` | Settings the two commands above read |
| `/etc/kiroshi/config.yml` | The Feature's options, as Kiroshi's system configuration layer |
| `/etc/s6-overlay/s6-rc.d/kiroshi` | The s6 service, which waits for `ansible-setup` when that exists |
| `/etc/sudoers.d/kiroshi` | Lets the service user restart this one service |
| `/var/lib/kiroshi` | State, on the declared volume |

`kiroshi-update` installs into a new directory and switches the link last, so a failed update leaves the running version alone. It reads the Node.js version a release needs from the package, so a release that needs a newer one can still be installed without a rebuild.

## Verify a change

Run `node scripts/packaging/verify-devcontainer-feature.mjs` with Docker available. Its three parts run at the same time; name one (`install`, `combined`, or `agent`) to run it alone.

## Signed-frontend stall recovery note

Dev Container port forwarding (VS Code / Dev Containers CLI / SSH / Docker Desktop) terminates TCP at the host forwarder before opening a separate connection into the Linux container. Only a direct Linux TCP path without an intermediary forwarder enables kernel send-queue stall detection; behind a Dev Container forwarder, only service-side heartbeat pauses are detected automatically, and Desktop users recover via **View → Restore Bundled Frontend** if five network stalls exhaust Chromium's per-host connection limit. See [Recover a window](../../packages/service/README.md#recover-a-window).
