---
title: Deploy Kiroshi as a container
product: kiroshi
order: 7
---

# Deploy Kiroshi as a container

The `ghcr.io/wyrd-company/kiroshi` container image runs a pinned, SHA-256 and SHA-512 verified `@wyrd-company/kiroshi` release on Node.js `26.15.1` as foreground PID 1 under non-root user `kiroshi` (`10001:10001`). Stopping the container sends `SIGTERM` for a clean exit.

## Persistent storage, configuration files, and secrets

Mount a persistent volume at `/var/lib/kiroshi` (`state: /var/lib/kiroshi` in the image's default `/etc/kiroshi/config.yml`). The image initializes `/var/lib/kiroshi` with ownership `10001:10001` and mode `0700` so Docker named volumes inherit private permissions automatically. For host bind mounts, ensure ownership is `10001:10001` with mode `0700`, and mount any secret file (`KIROSHI_OIDC_CLIENT_SECRET_FILE`) readable only by UID `10001` (`mode 0600`).

You can configure the container by mounting a YAML file at `/etc/kiroshi/config.yml` (or passing `--config` / `KIROSHI_CONFIG`), overriding settings with `KIROSHI_*` environment variables, or retrieving secrets natively from OpenBao/Vault over HTTPS or a mounted `unix://` socket. See [CLI and configuration reference](cli-and-configuration.md) for the full schema and downloadable examples, and [Keep credentials in OpenBao](keep-secrets-in-openbao.md) for the credentials that service owners enter.

## Personal loopback deployment

Bind the published port strictly to `127.0.0.1` on Desktop's machine and set `KIROSHI_ORIGIN` to the host loopback origin including the published port:

```sh
docker volume create kiroshi-state

docker run -d --name kiroshi \
  -p 127.0.0.1:3780:3780 \
  -v kiroshi-state:/var/lib/kiroshi \
  -e KIROSHI_ROLE=controller \
  -e KIROSHI_ORIGIN=http://127.0.0.1:3780 \
  -e KIROSHI_LISTEN=0.0.0.0:3780 \
  ghcr.io/wyrd-company/kiroshi:latest
```

## Shared private HTTPS Controller

Desktop refuses public hosts and accepts only loopback, private network addresses, `.lan`, `.local`, `home.arpa`, or `.ts.net` names over HTTPS.

- **Direct TLS:** mount your certificate and key and set `KIROSHI_TLS_CERT` and `KIROSHI_TLS_KEY`.
- **Behind a TLS-terminating proxy (such as `tailscale serve`):** keep `KIROSHI_ORIGIN=https://<private-host>` and listen on plain HTTP (`KIROSHI_LISTEN=0.0.0.0:3780`) without TLS files.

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
  ghcr.io/wyrd-company/kiroshi:latest
```

## Separate Agent container

This setup supports people's pairings. Coding agents on this server get no tools from Kiroshi and thread calls without a person are unavailable. To [offer tools](agent-tools.md#on-the-server), install the Agent where T3 Code runs. Sharing the data directory alone still leaves the command and socket out of reach.

Run a separate Agent container sharing the network namespace of its T3 Code server (`--network container:<t3-server-container>`) so it reaches the loopback server at `http://127.0.0.1:3773` and connects outbound to the Controller without exposing an inbound port:

```sh
docker run -d --name kiroshi-agent \
  --network container:<t3-server-container> \
  -v kiroshi-agent-state:/var/lib/kiroshi \
  -v /etc/kiroshi/ca.pem:/tls/ca.pem:ro \
  -e KIROSHI_ROLE=agent \
  -e KIROSHI_AGENT_CONTROLLER=https://kiroshi.lan:8443 \
  -e KIROSHI_AGENT_SERVER=http://127.0.0.1:3773 \
  -e KIROSHI_AGENT_CA_CERT=/tls/ca.pem \
  ghcr.io/wyrd-company/kiroshi:latest
```

The Agent requests enrollment and waits until a service owner approves it (see [Enroll and manage Kiroshi Agents](manage-agents.md)). Replacement containers keep the enrollment in the `kiroshi-agent-state` volume.

## Verify the deployment

Run `docker exec kiroshi kiroshi config validate` to validate the effective configuration, run `docker inspect --format '{{.State.Health.Status}}' kiroshi` and confirm `healthy`, then inspect the signing fingerprint with `docker exec kiroshi kiroshi fingerprint --state /var/lib/kiroshi` before approving it in Desktop.
