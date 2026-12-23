---
title: Run Kiroshi in a Dev Container
product: kiroshi
order: 2
---

# Run Kiroshi in a Dev Container

The Kiroshi Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`) provisions Node.js `>=26.14.0` when needed, installs a pinned `@wyrd-company/kiroshi` release with SHA-512 verification and lifecycle scripts disabled, mounts a persistent volume scoped to `${devcontainerId}` at `/var/lib/kiroshi`, and supervises Kiroshi from `postStartCommand`.

## Combined mode (personal standalone development container)

Use `role: "combined"` when a personal development container runs its own Controller and local Agent alongside a T3 Code server. Forward the container port to a loopback port on Desktop's machine and set `origin` to that exact loopback origin. During `0.x` releases, reference `:latest` or pin an exact version (`:0.1.0`) or minor line (`:0.1`); floating major tags (`:1`) begin at `1.0.0`.

```json
{
  "features": {
    "ghcr.io/wyrd-company/kiroshi-features/kiroshi:latest": {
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

Replace `<owner-subject>` with your OpenID Connect subject identifier. Register `<origin>/oauth/callback` at your provider.

## Agent-only mode (connected to a shared Controller)

Use `role: "agent"` when a team runs a shared Kiroshi Controller outside its development containers. In Agent-only mode, the Feature exposes no port, starts no frontend HTTP server and no scheduler, and supervises one Kiroshi Agent connected outbound to `controllerOrigin`.

```json
{
  "features": {
    "ghcr.io/wyrd-company/kiroshi-features/kiroshi:latest": {
      "role": "agent",
      "controllerOrigin": "https://kiroshi.lan:8443",
      "serverUrl": "http://127.0.0.1:3773",
      "caCert": "/etc/kiroshi/ca.pem"
    }
  }
}
```

The Agent requests enrollment on first start and waits until a service owner approves it on the Controller. Set `enrollCodeFile` only to enroll with a single-use code instead.

Never bake secrets or enrollment codes into `devcontainer.json` or the container image. Provide `oidcClientSecretFile` or `enrollCodeFile` at runtime as a mode-`0600` file owned by the development user, or point `configFile` (or `KIROSHI_CONFIG`) at a YAML configuration file that retrieves secrets from OpenBao/Vault or a credential helper.

## Supervise, inspect, and rebuild

- Check supervisor status, child PID, role, and restart count:

```sh
/usr/local/share/kiroshi/status.sh
```

- Stop the supervisor cleanly and keep it stopped:

```sh
/usr/local/share/kiroshi/stop.sh
```

- Re-running `/usr/local/share/kiroshi/post-start.sh` holds an atomic per-installation lock at `/var/lib/kiroshi/supervisor.lock` and reuses the already-running supervisor without starting a second process.
- Because the Feature declares a named volume (`kiroshi-state-${devcontainerId}` mounted at `/var/lib/kiroshi`), rebuilding the development container preserves the signing key, Agent Ed25519 key, pairings, settings, installed plugin pins, and cached packages.

## Verify the setup

In combined mode, check `curl http://127.0.0.1:3780/healthz` from the host and open `http://127.0.0.1:3780` in Desktop via **View → Use Custom Frontend…**. In Agent-only mode, confirm `/usr/local/share/kiroshi/status.sh` reports the Agent running and approve the pending Agent on your shared Controller as described in [Enroll and manage Kiroshi Agents](manage-agents.md).
