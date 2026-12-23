# Kiroshi GHCR container image (`ghcr.io/wyrd-company/kiroshi`)

The container image runs the exact pinned `@wyrd-company/kiroshi` npm package (verified by SHA-256 and SHA-512 SRI integrity at build time) on Node.js `26.14.0` as the foreground PID 1 process under non-root user `kiroshi` (`10001:10001`). Stopping the container sends `SIGTERM` for a clean exit (`0`), and any unexpected exit ends the container and every worker in its PID namespace.

## Persistent storage, configuration files, and non-root ownership

Mount a persistent volume at `/var/lib/kiroshi` (`state: /var/lib/kiroshi` in the image's default `/etc/kiroshi/config.yml`). The image initializes `/var/lib/kiroshi` with ownership `10001:10001` and mode `0700` so Docker named volumes inherit private non-root permissions automatically. When using a host bind mount, ensure the host directory is owned by `10001:10001` with mode `0700` and that any mounted secret files (`KIROSHI_OIDC_CLIENT_SECRET_FILE`, `KIROSHI_AGENT_ENROLL_CODE_FILE`) are readable only by UID `10001` (`mode 0600`). You may also mount a custom `/etc/kiroshi/config.yml` (or set `KIROSHI_CONFIG` / `--config`) and retrieve secrets from OpenBao/Vault over HTTPS or a mounted `unix://` socket.

## Personal loopback deployment

Bind the published port strictly to `127.0.0.1` on Desktop's machine and set `KIROSHI_ORIGIN` to the host loopback address including the published port. Register `<KIROSHI_ORIGIN>/oauth/callback` as the OIDC redirect URI when sign-in is enabled.

```sh
docker volume create kiroshi-state

docker run -d --name kiroshi \
  -p 127.0.0.1:3780:3780 \
  -v kiroshi-state:/var/lib/kiroshi \
  -e KIROSHI_ROLE=controller \
  -e KIROSHI_ORIGIN=http://127.0.0.1:3780 \
  -e KIROSHI_LISTEN=0.0.0.0:3780 \
  ghcr.io/wyrd-company/kiroshi:<version>
```

## Shared private HTTPS Controller

Desktop refuses public HTTP/HTTPS origins and accepts only loopback, private network addresses, `.lan`, `.local`, `home.arpa`, or `.ts.net` names over HTTPS. Provide the external HTTPS origin in `KIROSHI_ORIGIN` (used for `/kiroshi-config.json`, OIDC callbacks, and Agent connections).

- **Direct TLS:** mount the server certificate and private key and pass `KIROSHI_TLS_CERT` and `KIROSHI_TLS_KEY`.
- **Behind a TLS-terminating proxy (such as `tailscale serve`):** keep `KIROSHI_ORIGIN=https://<private-host>` and listen on plain HTTP (`KIROSHI_LISTEN=0.0.0.0:3780`) without TLS files; Kiroshi still enforces the `Host` header against `KIROSHI_ORIGIN`.

```sh
docker run -d --name kiroshi-controller \
  -p 8443:8443 \
  -v kiroshi-controller-state:/var/lib/kiroshi \
  -v /etc/kiroshi/tls:/tls:ro \
  -v /etc/kiroshi/oidc-secret:/run/secrets/oidc-secret:ro \
  -e KIROSHI_ROLE=controller \
  -e KIROSHI_ORIGIN=https://kiroshi.lan:8443 \
  -e KIROSHI_LISTEN=0.0.0.0:8443 \
  -e KIROSHI_TLS_CERT=/tls/cert.pem \
  -e KIROSHI_TLS_KEY=/tls/key.pem \
  -e KIROSHI_OIDC_ISSUER=https://idp.example.com/realms/team \
  -e KIROSHI_OIDC_CLIENT_ID=kiroshi \
  -e KIROSHI_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc-secret \
  -e KIROSHI_OWNERS='["<owner-subject>"]' \
  ghcr.io/wyrd-company/kiroshi:<version>
```

## Separate Agent role and combined mode

- **Separate Agent (`KIROSHI_ROLE=agent`):** run the Agent container in the same network namespace as its T3 Code server (`--network container:<t3-server-container>`) so it reaches the loopback T3 Code server at `http://127.0.0.1:3773` and connects outbound to the Controller's HTTPS origin without exposing any inbound port, frontend, or scheduler. On first start with an empty state volume, mint a single-use enrollment code on the Controller (`POST /api/agents/enrollment-codes`), write it to a mode-`0600` file owned by UID `10001`, mount it as `KIROSHI_AGENT_ENROLL_CODE_FILE` (or configure an OpenBao/Vault or credential helper source in YAML), and approve the pending Agent (`POST /api/v1/changes` with `agent.approve`). Starting an unenrolled Agent without an enrollment code fails with exit code `2`. Once enrolled (`/var/lib/kiroshi/identity.json` persisted), remove the single-use file and omit `KIROSHI_AGENT_ENROLL_CODE_FILE` on later container replacements.

```sh
# First start (enrollment): mount a mode-0600 single-use enrollment code file owned by UID 10001.
docker run -d --name kiroshi-agent \
  --network container:<t3-server-container> \
  -v kiroshi-agent-state:/var/lib/kiroshi \
  -v /etc/kiroshi/ca.pem:/tls/ca.pem:ro \
  -v /etc/kiroshi/enroll.code:/run/secrets/enroll.code:ro \
  -e KIROSHI_ROLE=agent \
  -e KIROSHI_AGENT_CONTROLLER=https://kiroshi.lan:8443 \
  -e KIROSHI_AGENT_SERVER=http://127.0.0.1:3773 \
  -e KIROSHI_AGENT_CA_CERT=/tls/ca.pem \
  -e KIROSHI_AGENT_ENROLL_CODE_FILE=/run/secrets/enroll.code \
  ghcr.io/wyrd-company/kiroshi:<version>
```

After approval, subsequent container replacements reuse `/var/lib/kiroshi/identity.json` and `agent-key.pem` without `KIROSHI_AGENT_ENROLL_CODE_FILE`.

- **Combined mode (`KIROSHI_ROLE=combined`):** set `KIROSHI_OIDC_ISSUER`, `KIROSHI_OIDC_CLIENT_ID`, and `KIROSHI_AGENT_SERVER` while sharing the T3 Code server's network namespace.

## Replacing and upgrading containers

Stop the running container cleanly (`docker stop kiroshi`), remove it (`docker rm kiroshi`), and start the replacement container pinned to the target image tag with the same persistent volume mounted at `/var/lib/kiroshi`. Signing identity, pairings, layered settings, installed plugin pins, dependencies, per-user data, and Agent keys survive replacement intact.

## Signed-frontend stall recovery note

Docker port publishing (`-p`) on Linux routes connections through either kernel NAT (direct TCP to the container's Linux service, preserving kernel send-queue stall detection) or `docker-proxy` / a userland proxy (which terminates TCP before the container, limiting automatic recovery to service-side heartbeat pauses). On macOS and Windows Docker Desktop, host-to-VM port forwarding always terminates TCP before the Linux container; see [Recover a window](../../packages/service/README.md#recover-a-window).
