# Kiroshi Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`)

This page is for maintainers of the Feature. [Run Kiroshi in a Dev Container](../user/devcontainer.md) covers its use, and the [Feature README](../../packaging/devcontainer-feature/src/kiroshi/README.md) lists its options.

The Feature follows the conventions in the [devcontainers repository's AGENTS.md](https://github.com/wyrd-company/devcontainers/blob/main/AGENTS.md). [Run the Dev Container Feature under s6-overlay](../decisions/devcontainer-feature-under-s6.yml) records why, and lists every departure from them.

## What the installer sets up

With `role: agent` the installation is `/opt/kiroshi`, and otherwise `~/.local/share/kiroshi`. The table calls it `<root>`.

| Path | Purpose |
| --- | --- |
| `<root>/versions/<version>` | One npm installation per version, owned by the service user, with a `node` link to its runtime |
| `<root>/current` | Link to the selected version |
| `<root>/known-good` | Link to the last version that stayed running, or until one has, to the first version that was replaced, which `kiroshi-update` names as the one to go back to |
| `<root>/node/<version>` | Private Node.js, downloaded only when the container's own is too old or has no working npm |
| `<root>/staged.json`, `pending.json`, `trial.json`, `outcome.json` | For an Agent: the release that was prepared, the one to try at the next start, the one whose only trial start was used, and how the last attempt ended |
| `<root>/agent.sock` | For an Agent: answers what runs on it, and takes the request to hand over |
| `/usr/local/bin/kiroshi` | Runs the selected version |
| `/usr/local/bin/kiroshi-service` | Starts the service in the foreground |
| `/usr/local/bin/kiroshi-update` | Installs and selects a version; the installer uses it too |
| `/usr/local/lib/kiroshi/launcher.mjs` | Tries a queued release of an Agent once, and keeps it or leaves the one before selected |
| `/usr/local/lib/kiroshi/config.env` | Settings the commands above read, and `KIROSHI_UPDATER_CAPABILITIES`, without which an Agent does not let the Controller update it |
| `/etc/kiroshi/config.yml` | The Feature's options, as Kiroshi's system configuration layer |
| `/etc/s6-overlay/s6-rc.d/kiroshi` | The s6 service, which waits for `ansible-setup` when that exists |
| `/etc/sudoers.d/kiroshi` | Lets the service user restart this one service and read whether it should run, and nothing else; the installer adds `sudo` when the image has none |
| `/var/lib/kiroshi` | State, on the declared volume |

`kiroshi-update` installs into a new directory and switches the link last, so a release that fails to install leaves the selected and running version alone. With a Controller, a release that installs but does not stay running remains selected: the command exits with an error that names the last version that stayed running, and `kiroshi-update <that version>` restores it. That version stays installed until another one has worked. It reads the Node.js version a release needs from the package, so a release that needs a newer one can still be installed without a rebuild.

An Agent changes its release only when nothing would be interrupted or lost:

1. `kiroshi-update` installs the release, checks that it accepts the service's configuration, and writes `staged.json`. The Agent runs the same command with `--stage-only` when the Controller asks for an update.
2. The running Agent takes the request to hand over when no call runs on it. In the same turn of its event loop it renames `staged.json` to `pending.json` and stops taking work. Then it exits, and s6 starts `kiroshi-service`.
3. `kiroshi-service` has `launcher.mjs` rename `pending.json` to `trial.json` and run the release as its child. Once the release answered on `agent.sock` for five seconds, the launcher points `current` at it. Otherwise it stops the release and exits, and the next start finds the used trial and runs `current`, which never changed. This needs no network and no command that is still running.

A release says in its `package.json` that it answers on the socket, with `"kiroshiUpdate": { "handoff": 1 }`, which `scripts/packaging/pack-npm.mjs` writes. One without it is watched for five seconds for staying alive. A release that saves state that an older one cannot read has to name the oldest release that can, as `stateReadableFrom` there, and then refuses to replace an older one.

## Release a change

The Feature is its own release unit, `kiroshi-feature`, with its own version and [changelog](../../packaging/devcontainer-feature/src/kiroshi/CHANGELOG.md). Add an intent for every change its users notice:

```sh
intentional add --release-unit kiroshi-feature:patch --message "Describe the user-visible change."
```

A Kiroshi release does not need a Feature release, because the Feature installs the latest Kiroshi. The [release runbook](release-runbook.md) describes both. Feature 0.2.2 and earlier were released with Kiroshi, so [Kiroshi's changelog](../../CHANGELOG.md) covers them.

## Verify a change

`node --test packages/service/test/feature-launcher.test.mjs` runs the launcher against releases that fail in every way, in about 40 seconds. Run `node scripts/packaging/verify-devcontainer-feature.mjs` with Docker available. Its four parts run at the same time; name one (`install`, `cli`, `combined`, or `agent`) to run it alone. The `cli` part builds the user guide's combined-mode example with the [Dev Container CLI](https://github.com/devcontainers/cli), which it downloads from npm. Each image it builds must pass `scripts/packaging/check-sudo-no-all.sh`, a copy of the same check in the devcontainers repository.

## Signed-frontend stall recovery note

Dev Container port forwarding (VS Code / Dev Containers CLI / SSH / Docker Desktop) terminates TCP at the host forwarder before opening a separate connection into the Linux container. Only a direct Linux TCP path without an intermediary forwarder enables kernel send-queue stall detection; behind a Dev Container forwarder, only service-side heartbeat pauses are detected automatically, and Desktop users recover via **View → Restore Bundled Frontend** if five network stalls exhaust Chromium's per-host connection limit. See [Recover a window](../../packages/service/README.md#recover-a-window).
