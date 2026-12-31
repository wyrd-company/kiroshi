---
title: Run Kiroshi in a Dev Container
product: kiroshi
order: 2
---

# Run Kiroshi in a Dev Container

The Kiroshi Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`) installs Kiroshi and runs it as an [s6-overlay](https://github.com/just-containers/s6-overlay) service under the development user. You can [update Kiroshi](#update-kiroshi) in the running container, without a rebuild.

The Feature needs a Debian or Ubuntu image that starts s6-overlay 3, such as `ghcr.io/wyrd-company/devcontainers/base`, and `"overrideCommand": false` so that the image's own entrypoint runs. It installs Kiroshi 0.2.1 or later.

## Combined mode (personal standalone development container)

Use `role: "combined"` when a personal development container runs its own Controller and local Agent alongside a T3 Code server. Forward the container port to a loopback port on Desktop's machine and set `origin` to that exact loopback origin. During `0.x` releases, reference the Feature as `:latest` or pin an exact version (`:0.3.0`) or minor line (`:0.3`); floating major tags (`:1`) begin at `1.0.0`. The tag selects the Feature, and its `version` option selects Kiroshi.

```json
{
  "image": "ghcr.io/wyrd-company/devcontainers/base:noble",
  "overrideCommand": false,
  "features": {
    "ghcr.io/wyrd-company/kiroshi-features/kiroshi:latest": {
      "role": "combined",
      "port": "3780",
      "origin": "http://127.0.0.1:3780",
      "serverUrl": "http://127.0.0.1:3773",
      "oidcIssuer": "https://idp.example.com/realms/team",
      "oidcClientId": "kiroshi-dev",
      "owners": "<owner-subject>"
    }
  },
  "forwardPorts": [3780]
}
```

Replace `<owner-subject>` with your OpenID Connect subject identifier. Separate several with commas, and put a subject that itself contains a comma or a quote in `~/.config/kiroshi/config.yml` instead. Register `<origin>/oauth/callback` at your provider.

Kiroshi listens on `127.0.0.1` inside the container, which port forwarding reaches. Set `host` to `0.0.0.0` when you publish the port with Docker instead. With the Caddy Feature installed, set `dnsName` to a private name, such as `kiroshi.example.lan`, to serve Kiroshi at `https://<dnsName>`. Remove `origin` from the example then, and register `https://<dnsName>/oauth/callback` at your provider. Kiroshi always uses that origin and the Feature's `host` and `port` in that case. It ignores `KIROSHI_ORIGIN` and `KIROSHI_LISTEN`, and a valid `origin` or `listen` in a configuration file. If you set `oidcRedirectUri`, `KIROSHI_OIDC_REDIRECT_URI`, or `oidc.redirect-uri` for an earlier address, change it to the new callback or remove it.

## Agent-only mode (connected to a shared Controller)

Use `role: "agent"` when a team runs a shared Kiroshi Controller outside its development containers. In Agent-only mode, the Feature exposes no port, starts no frontend HTTP server and no scheduler, and runs one Kiroshi Agent connected outbound to `controllerOrigin`.

```json
{
  "image": "ghcr.io/wyrd-company/devcontainers/base:noble",
  "overrideCommand": false,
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

The Agent requests enrollment on first start and waits until a service owner approves it on the Controller.

Never bake secrets into `devcontainer.json` or the container image. Provide `oidcClientSecretFile` at runtime as a mode-`0600` file owned by the development user, or point `configFile` (or `KIROSHI_CONFIG`) at a YAML configuration file that retrieves secrets from OpenBao/Vault or a credential helper.

That file replaces every setting the Feature's options made, so put the complete configuration in it. The exception is `dnsName`: with it set, the listening address and the origin stay the Feature's. Keep its state under `/var/lib/kiroshi`, or a rebuild loses it and the Agent must enroll again:

- Set `state: /var/lib/kiroshi`. A Controller keeps its state there. An Agent keeps its key there too, or in `/var/lib/kiroshi/agent` in combined mode.
- `agent.state` in the file overrides that directory for the Agent, and `KIROSHI_AGENT_STATE` overrides both. An Agent that uses either is safe as long as that directory is under `/var/lib/kiroshi`.

For an Agent that is already enrolled, keep the directory it uses now. To check, run `kiroshi config show --config <file>` as the development user, with the service's `KIROSHI_*` variables set.

To change single settings and keep the rest, use `~/.config/kiroshi/config.yml` or `KIROSHI_*` variables instead. Set the variables in `containerEnv`, because the service does not see `remoteEnv`.

## Update Kiroshi

Run the update command as the development user:

```sh
kiroshi-update
```

Before you update a Controller from 0.6.1, follow [Update a Controller in a Dev Container](update-devcontainer.md), which makes a backup first. The command installs the latest release beside the running one, restarts the service on it, and checks that it stays running. A service that you stopped stays stopped until you [start it](#stop-and-restart-the-service). The Agent reconnects with the same identity, so nobody approves it again. Work that is running on it is interrupted by the restart.

- Install a specific release: `kiroshi-update 0.3.0`. Use this to go back too, for a Controller of 0.7.0 only together with [the backup from before](update-devcontainer.md#go-back-to-061). The last version that worked stays installed, and a failed update names it. Going back to an installed version needs no network.
- Install now and restart later: `kiroshi-update --no-restart`.
- See the selected, running, and installed versions: `kiroshi-update --status`.

A rebuild installs the Feature's `version` option again, which is `latest` by default. To keep one version across rebuilds, set `version` to it.

## Stop and restart the service

s6-overlay restarts Kiroshi when it exits. The commands need root; the Wyrd base image lets its `vscode` user run them with `sudo`:

```sh
sudo /command/s6-svc -r /run/service/kiroshi    # restart
sudo /command/s6-svc -d /run/service/kiroshi    # stop, until started again or the container restarts
sudo /command/s6-svc -u /run/service/kiroshi    # start
sudo /command/s6-svstat /run/service/kiroshi    # status
```

Kiroshi writes its log to the container's log, which `docker logs` shows.

## State across rebuilds

The Feature declares a named volume, `kiroshi-state-${devcontainerId}`, at `/var/lib/kiroshi`. It keeps the signing key, the Agent's key, pairings, settings, installed plugin pins, and cached packages when you rebuild the container. Kiroshi itself is installed in `~/.local/share/kiroshi`. If you mount a volume over that directory or your whole home, it hides the version that a rebuild installs; run `kiroshi-update` to install one there. A `configFile` or `KIROSHI_CONFIG` file must [keep its state there](#agent-only-mode-connected-to-a-shared-controller).

## Verify the setup

In combined mode, check `curl http://127.0.0.1:3780/healthz` from the host and open `http://127.0.0.1:3780` in Desktop via **View → Use Custom Frontend…**. With `dnsName`, use `https://<dnsName>` in both places: the loopback address answers the health check, but Desktop cannot open it. For that address, `<dnsName>` must resolve in the container and on Desktop's machine, and both must trust the certificate that Caddy uses. If the check reports a name or certificate error, fix that in the setup of the [Caddy Feature](https://github.com/wyrd-company/devcontainers/tree/main/src/features/caddy). In Agent-only mode, check that `kiroshi-update --status` shows a running version and approve the pending Agent on your shared Controller as described in [Enroll and manage Kiroshi Agents](manage-agents.md).
