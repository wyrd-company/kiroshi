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

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `version` | string | `latest` | Kiroshi release to install: `latest` or an exact version such as `0.3.0`. `kiroshi-update` changes it later without a rebuild. |
| `packageIntegrity` | string | empty | Optional SHA-512 SRI digest (sha512-...) the npm package must have. Requires an exact `version`. |
| `npmRegistry` | string | `https://registry.npmjs.org` | [npm](https://www.npmjs.com) registry URL that installs and updates read @wyrd-company/kiroshi from. It stays in the image, so it must not contain credentials. |
| `nodeVersion` | string | `26.14.0` | [Node.js](https://nodejs.org) version downloaded for Kiroshi when the container's own is too old or has no working npm. A release that needs a newer one gets the version it needs. |
| `configFile` | string | empty | Optional path to a YAML configuration file passed to Kiroshi via --config. It replaces the settings these options make, except the listening address and the origin when `dnsName` is set, so keep its state under `/var/lib/kiroshi`: set `state: /var/lib/kiroshi`, and any `agent.state` or `KIROSHI_AGENT_STATE` to a directory under it. |
| `role` | string | `combined` | Kiroshi service role: combined (default standalone installation), controller, or agent (Agent-only, no frontend or scheduler). |
| `serviceUser` | string | `automatic` | User account that runs Kiroshi and owns its installation. Automatic selection prefers the remote user, container user, `vscode`, then `root`. |
| `host` | string | `127.0.0.1` | Interface Kiroshi listens on in combined or controller roles. `localhost` is normalized to `127.0.0.1`. Ignored in agent role. |
| `port` | string | `3780` | Container listening port for combined or controller roles (ignored in agent role). |
| `origin` | string | empty | External Controller origin Desktop uses, including any forwarded loopback port. Empty means `https://<dnsName>`, or `http://127.0.0.1:<port>` without one. Ignored in agent role. |
| `dnsName` | string | empty | Optional fully qualified DNS name that serves Kiroshi through the [Caddy](https://caddyserver.com) Feature. Kiroshi then always listens on `host` and `port`, and its origin is `https://<dnsName>`. Desktop accepts private names only, such as names under `.lan`, `.local`, `.home.arpa`, or `.ts.net`. |
| `controllerOrigin` | string | empty | Shared Kiroshi Controller origin when role is agent. |
| `serverUrl` | string | `http://127.0.0.1:3773` | Local [T3 Code](https://github.com/pingdotgg/t3code) server URL inside the development container for combined and agent roles. |
| `oidcIssuer` | string | empty | OpenID Connect issuer URL for Kiroshi sign-in in combined or controller roles. The other `oidc` options apply only when this is set. |
| `oidcClientId` | string | empty | OpenID Connect client ID for Kiroshi sign-in. |
| `oidcClientSecretFile` | string | empty | Runtime path to a mode-600 file holding the confidential OIDC client secret (never baked into the image). |
| `oidcRedirectUri` | string | empty | Optional registered OIDC callback URI (defaults to <origin>/oauth/callback). |
| `owners` | string | empty | Comma-separated OIDC subjects of the service owners. Applies with `oidcIssuer`, or when your own configuration sets the issuer. |
| `pairingOrigins` | string | empty | Comma-separated additional allowed direct-pairing origins, such as `https://t3.example.lan:3773`. |
| `caCert` | string | empty | Path to a private CA certificate PEM file used by an Agent to verify a private HTTPS Controller. |
| `enrollCodeFile` | string | empty | Optional runtime path to a mode-600 file holding a single-use Agent enrollment code. Without it, the Agent requests enrollment and waits for a service owner to approve it. |

## Well-known locations

| Path | Contents |
| --- | --- |
| `/etc/kiroshi/config.yml` | The options, as Kiroshi's lowest configuration layer |
| `~/.config/kiroshi/config.yml` | Your own settings, which override the options, except the listening address and the origin when `dnsName` is set |
| `/var/lib/kiroshi` | State, on the declared volume |
| `~/.local/share/kiroshi` | Installed versions; a mount over it hides the version that the image installed |
| `/run/service/kiroshi` | The running s6 service |

## Environment variables

The service reads `KIROSHI_*` variables from the container's environment, so set them in `containerEnv`. It does not see `remoteEnv`.

## Integrations

- **Caddy:** with the Caddy Feature installed, `dnsName` serves a Controller or combined installation at `https://<dnsName>`. Leave `origin` out, or set it to that address. The name must resolve, and Desktop's machine must trust Caddy's certificate.
- **[Ansible](https://www.ansible.com):** with the Ansible Feature installed, Kiroshi starts only after `ansible-setup` succeeds.
- **Secrets:** your own configuration file can read the client secret and the enrollment code from [OpenBao](https://openbao.org), or from a command, so that neither is written to disk.

## State

The Feature declares one mount: the volume `kiroshi-state-${devcontainerId}` at `/var/lib/kiroshi`. It holds the Agent's key and its own enrollment record, the signing key, pairings, and plugin state, so a rebuilt container stays the same Agent. An owner's approval is kept by the Controller: on this volume in combined mode, and on the shared Controller for an Agent-only container.

A file named by `configFile` or `KIROSHI_CONFIG` replaces the Feature's settings, including the state path. With `dnsName` set, the listening address and the origin stay the Feature's. State outside `/var/lib/kiroshi` is lost at the next rebuild, so set `state: /var/lib/kiroshi` in the file. An Agent can use another directory through `agent.state` or `KIROSHI_AGENT_STATE`, which override `state` for its key; that directory must be under `/var/lib/kiroshi` too. Do not change the directory of an Agent that is already enrolled.

See [Run Kiroshi in a Dev Container](https://wyrd.foo/docs/kiroshi/devcontainer) for setup, updates, and stopping the service.

## Trademarks

Kiroshi is an unofficial build of the T3 Code web app and is not affiliated with or endorsed by T3 Tools, Inc. All trademarks belong to their holders. The logo is Kiroshi's own mark, from [logo.svg](https://github.com/wyrd-company/kiroshi/blob/main/docs/user/assets/brand/logo.svg).
