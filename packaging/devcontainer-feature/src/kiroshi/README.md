# Kiroshi

Installs [Kiroshi](https://wyrd.foo/docs/kiroshi) and runs it as an [s6-overlay](https://github.com/just-containers/s6-overlay) service: a standalone installation (`combined`), a Controller, or an Agent for a shared Controller. `kiroshi-update` changes the version in the running container, without a rebuild. The Feature requires a Debian/Ubuntu image with s6-overlay 3 as PID 1, such as `ghcr.io/wyrd-company/devcontainers/base`, and supports `amd64` and `arm64`.

```json
{
  "image": "ghcr.io/wyrd-company/devcontainers/base:noble",
  "overrideCommand": false,
  "features": {
    "ghcr.io/wyrd-company/kiroshi-features/kiroshi:latest": {
      "role": "agent",
      "controllerOrigin": "https://kiroshi.lan:8443"
    }
  }
}
```

## Options

| Option | Default | Description |
| --- | --- | --- |
| `version` | `latest` | Kiroshi release to install: `latest` or an exact version such as `0.3.0`. `kiroshi-update` changes it later without a rebuild. |
| `packageIntegrity` | empty | Optional SHA-512 SRI digest (sha512-...) the npm package must have. Requires an exact `version`. |
| `npmRegistry` | `https://registry.npmjs.org` | npm registry URL that installs and updates read @wyrd-company/kiroshi from. |
| `nodeVersion` | `26.14.0` | Node.js version downloaded for Kiroshi when the container's own is too old. A release that needs a newer one gets the version it needs. |
| `configFile` | empty | Optional path to a YAML configuration file passed to Kiroshi via --config. It replaces the settings these options make, so it must set `state: /var/lib/kiroshi` to keep state on the volume. |
| `role` | `combined` | Kiroshi service role: combined (default standalone installation), controller, or agent (Agent-only, no frontend or scheduler). |
| `serviceUser` | `automatic` | User account that runs Kiroshi and owns its installation. Automatic selection prefers the remote user, container user, `vscode`, then `root`. |
| `host` | `127.0.0.1` | Interface Kiroshi listens on in combined or controller roles. `localhost` is normalized to `127.0.0.1`. Ignored in agent role. |
| `port` | `3780` | Container listening port for combined or controller roles (ignored in agent role). |
| `origin` | empty | External Controller origin Desktop uses, including any forwarded loopback port. Empty means `https://<dnsName>`, or `http://127.0.0.1:<port>` without one. Ignored in agent role. |
| `dnsName` | empty | Optional fully qualified DNS name that serves Kiroshi through the Caddy Feature. Desktop accepts private names only, such as names under `.lan`, `.local`, `.home.arpa`, or `.ts.net`. |
| `controllerOrigin` | empty | Shared Kiroshi Controller origin when role is agent. |
| `serverUrl` | `http://127.0.0.1:3773` | Local T3 Code server URL inside the development container for combined and agent roles. |
| `oidcIssuer` | empty | OpenID Connect issuer URL for Kiroshi sign-in in combined or controller roles. |
| `oidcClientId` | empty | OpenID Connect client ID for Kiroshi sign-in. |
| `oidcClientSecretFile` | empty | Runtime path to a mode-600 file holding the confidential OIDC client secret (never baked into the image). |
| `oidcRedirectUri` | empty | Optional registered OIDC callback URI (defaults to <origin>/oauth/callback). |
| `owners` | empty | JSON array of service owner OIDC subjects. |
| `pairingOrigins` | empty | JSON array of additional allowed direct-pairing origins. |
| `caCert` | empty | Path to a private CA certificate PEM file used by an Agent to verify a private HTTPS Controller. |
| `enrollCodeFile` | empty | Optional runtime path to a mode-600 file holding a single-use Agent enrollment code. Without it, the Agent requests enrollment and waits for a service owner to approve it. |

## State

The Feature declares one mount: the volume `kiroshi-state-${devcontainerId}` at `/var/lib/kiroshi`. It holds the Agent's key and approval, the signing key, pairings, and plugin state, so a rebuilt container stays the same Agent.

A file named by `configFile` or `KIROSHI_CONFIG` replaces the Feature's settings, including the state path. Set `state: /var/lib/kiroshi` in it, or the state is lost at the next rebuild.

See [Run Kiroshi in a Dev Container](https://wyrd.foo/docs/kiroshi/devcontainer) for setup, updates, and stopping the service.

## Trademarks

Kiroshi is an unofficial build of the T3 Code web app and is not affiliated with or endorsed by T3 Tools, Inc. All trademarks belong to their holders. This Feature has no logo.
