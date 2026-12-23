# Kiroshi Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`)

The Kiroshi Dev Container Feature provisions Node.js `>=26.14.0` (if not already present), installs an exact pinned `@wyrd-company/kiroshi` npm package (verified against `packageIntegrity` when set, with lifecycle scripts disabled), mounts a named persistent volume scoped to `${devcontainerId}` at `/var/lib/kiroshi`, and configures `postStartCommand` to start the bundled single-instance Kiroshi supervisor under the development user.

## Combined mode (standalone development container)

Use `role: "combined"` (the default) when a personal development container runs its own Kiroshi Controller and local Agent alongside a T3 Code server. Forward the container port to a loopback port on Desktop's machine and set `origin` to that exact loopback origin.

```json
{
  "features": {
    "ghcr.io/wyrd-company/kiroshi-features/kiroshi:<version>": {
      "version": "<version>",
      "role": "combined",
      "port": "3780",
      "origin": "http://127.0.0.1:3780",
      "serverUrl": "http://127.0.0.1:3773",
      "oidcIssuer": "https://idp.example.com/realms/team",
      "oidcClientId": "kiroshi-dev",
      "owners": "[\"<owner-subject>\"]"
    }
  },
  "forwardPorts": [3780]
}
```

## Agent-only mode (connected to a shared Controller)

Use `role: "agent"` when a team runs a shared Kiroshi Controller outside its development containers. In Agent-only mode the Feature forwards no port, starts no frontend HTTP server and no scheduler, and supervises exactly one Agent connected outbound to `controllerOrigin`. Desktop keeps the shared Controller's origin selected continuously even while individual development containers stop, restart, or rebuild.

```json
{
  "features": {
    "ghcr.io/wyrd-company/kiroshi-features/kiroshi:<version>": {
      "version": "<version>",
      "role": "agent",
      "controllerOrigin": "https://kiroshi.lan:8443",
      "serverUrl": "http://127.0.0.1:3773",
      "caCert": "/etc/kiroshi/ca.pem"
    }
  }
}
```

The Agent requests enrollment on first start and waits until a service owner approves it on the Controller. Set `enrollCodeFile` only to enroll with a single-use code instead.

Never bake secrets or enrollment codes into `devcontainer.json` or the container image; supply `oidcClientSecretFile` or `enrollCodeFile` at runtime via a mode-`0600` file owned by the development user, or pass `configFile` (or `KIROSHI_CONFIG`) pointing to a YAML configuration file that uses OpenBao/Vault or a credential helper.

## Supervision, crash recovery, and rebuild persistence

- **Single-supervisor idempotency:** `/usr/local/share/kiroshi/post-start.sh` holds an atomic per-installation lock (`/var/lib/kiroshi/supervisor.lock`) and waits up to `readyTimeoutMs` (default 30 seconds) for readiness. Repeating `postStartCommand` reuses the already-running supervisor without spawning a second process.
- **Process-group crash recovery:** the supervisor spawns the Kiroshi child in its own POSIX process group. If the child crashes unexpectedly, the supervisor immediately kills the entire child process group so no worker process survives, then restarts the child with capped exponential backoff up to `maxRestarts` (default 5 restarts within 60 seconds).
- **Intentional stop and status:** run `/usr/local/share/kiroshi/stop.sh` to stop the supervisor cleanly and keep it stopped; run `/usr/local/share/kiroshi/status.sh` to inspect supervisor state, child PID, role, and restart count.
- **Rebuild persistence:** because the Feature declares `source=kiroshi-state-${devcontainerId},target=/var/lib/kiroshi,type=volume`, rebuilding the development container preserves the signing key, Agent Ed25519 key, pairings, settings, installed plugin pins, and cached packages without reinstalling plugins. In Agent-only mode, the rebuilt Agent reconnects with its retained key and completes assignment reconciliation before running work.

## Signed-frontend stall recovery note

Dev Container port forwarding (VS Code / Dev Containers CLI / SSH / Docker Desktop) terminates TCP at the host forwarder before opening a separate connection into the Linux container. Only a direct Linux TCP path without an intermediary forwarder enables kernel send-queue stall detection; behind a Dev Container forwarder, only service-side heartbeat pauses are detected automatically, and Desktop users recover via **View → Restore Bundled Frontend** if five network stalls exhaust Chromium's per-host connection limit. See [Recover a window](../../packages/service/README.md#recover-a-window).
