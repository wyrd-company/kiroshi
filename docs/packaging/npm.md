# Kiroshi npm package (`@wyrd-company/kiroshi`)

The `@wyrd-company/kiroshi` npm package ships the Kiroshi service, its bundled `@wyrd-company/kiroshi-service-contract` runtime, the process supervisor, the pinned base Kiroshi frontend build and provenance metadata (`frontend/provenance.json`), and both license notices (`LICENSE` and `NOTICE.txt`). It installs into a clean Node.js `>=26.14.0` environment with no workspace links, development state, or secrets.

## Install and verify

Install an exact pinned version with lifecycle scripts disabled:

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@<version>
```

Check the reported version, frontend provenance, and license notices:

```sh
kiroshi version --json
```

Confirm that `version` matches `<version>`, `frontend.bundled` is `true`, `frontend.provenance.releaseInput.tag` matches the target Desktop release, and both `notices.license` and `notices.notice` are `true`.

## Run by role

Keep persistent state in a private directory outside the npm installation (`--state` or `KIROSHI_STATE`, mode `0700`). Never store state inside `node_modules`.

- **Combined mode (default standalone installation):** runs the Kiroshi Controller and a local Kiroshi Agent alongside a local T3 Code server. Both roles share the OS account and keep separate role stores (`<state>/controller` and `<state>/agent`).

```sh
kiroshi run --role combined \
  --state ~/.kiroshi/service \
  --origin http://127.0.0.1:3780 \
  --oidc-issuer https://idp.example.com/realms/team \
  --oidc-client-id kiroshi \
  --owners '["<owner-subject>"]' \
  --agent-server http://127.0.0.1:3773
```

- **Signed-out stock frontend only:** omit `--oidc-issuer` and `--agent-server` to serve the signed frontend to Desktop without sign-in or extensions.

```sh
kiroshi run --role controller --state ~/.kiroshi/service --origin http://127.0.0.1:3780
```

- **Controller alone:** runs the signed frontend, configuration web UI, extension API, MCP server, and scheduler without a local Agent. Passing `--agent-server` with `--role controller` is refused.

```sh
kiroshi run --role controller \
  --state /var/lib/kiroshi-controller \
  --origin https://kiroshi.lan:8443 \
  --listen 0.0.0.0:8443 \
  --tls-cert /etc/kiroshi/cert.pem \
  --tls-key /etc/kiroshi/key.pem \
  --oidc-issuer https://idp.example.com/realms/team \
  --oidc-client-id kiroshi \
  --oidc-client-secret-file /etc/kiroshi/oidc-secret \
  --owners '["<owner-subject>"]'
```

- **Agent alone:** runs alongside one T3 Code server and connects outbound to a Controller over `/ws/agent`. It starts no frontend HTTP server and no scheduler.

```sh
kiroshi run --role agent \
  --state /var/lib/kiroshi-agent \
  --agent-controller https://kiroshi.lan:8443 \
  --agent-server http://127.0.0.1:3773 \
  --agent-ca-cert /etc/kiroshi/ca.pem
```

The Agent requests enrollment and waits until a service owner approves it on the Controller; see [Enroll and manage Kiroshi Agents](../user/manage-agents.md).

You can also store all settings in `/etc/kiroshi/config.yml` or `~/.config/kiroshi/config.yml` (or pass `--config <file>` / `KIROSHI_CONFIG`), use OpenBao/Vault or credential helpers for secrets, and check configuration before starting with `kiroshi config validate` and `kiroshi config show`.

## Upgrade and rollback

Every `@wyrd-company/kiroshi` release bundles its matching frontend build. When you install a new pinned version and restart against the same `--state` directory, Kiroshi retains the previous active build as `knownGood`, activates the new bundled build under the same ML-DSA-44 signing key, and preserves all identities, pairings, configuration layers, plugin pins, and per-user data.

1. Stop the running Kiroshi process cleanly with `SIGTERM` so all workers exit and journal entries close before changing the package or moving stores.
2. Install the target pinned version:

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@<new-version>
```

3. Start Kiroshi again with the same `--state` directory. Check `kiroshi status --state <dir>` and `GET /healthz` to confirm the new version and retained `knownGood` build.

To roll back to the previous release, stop Kiroshi, reinstall the previous pinned npm version (`@wyrd-company/kiroshi@<previous-version>`), and restart with `--state <dir>` (or start the current binary with `kiroshi serve --rollback --state <dir>` to reactivate the retained `knownGood` frontend build immediately without reinstalling). Desktop windows can also choose **View → Restore Bundled Frontend** at any time.

## Signed-frontend stall recovery note

On Linux when Desktop connects directly to the npm service's TCP listener without an intermediary proxy, the service reads kernel TCP send queues to detect and reset stalled Desktop watch connections cleanly after blocked network delivery. On non-Linux hosts, or when a reverse proxy terminates TCP before it reaches the service, only service-side heartbeat pauses are detected automatically; see [Recover a window](../../packages/service/README.md#recover-a-window).
