---
title: Deploy Kiroshi as a container
product: kiroshi
order: 7
---

# Deploy Kiroshi as a container

The image `ghcr.io/wyrd-company/kiroshi` runs a Kiroshi release as the user `10001:10001`. Use it for yourself on one computer, or as the Controller that a team shares.

## What to keep, and how to configure it

Everything that Kiroshi keeps is in `/var/lib/kiroshi`. Give it a Docker volume. A folder of the host has to belong to `10001:10001` with mode `0700`, and a file with a secret to `10001` with mode `0600`.

The examples configure Kiroshi with `KIROSHI_*` variables. You can also mount a YAML file at `/etc/kiroshi/config.yml` that sets `state: /var/lib/kiroshi`. The [CLI and configuration reference](cli-and-configuration.md) has every setting. Kiroshi can read secrets from OpenBao, and [keep there what service owners enter](keep-secrets-in-openbao.md).

## Personal loopback deployment

Publish the port on `127.0.0.1` of Desktop's computer only. `KIROSHI_ORIGIN` is the address that you enter in Desktop:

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

Desktop needs HTTPS for a Controller on another computer. It accepts addresses of private networks and names that end in `.lan`, `.local`, `home.arpa` or `.ts.net`, and no public ones.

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

**With an Agent in a container of its own, coding agents get no tools from plugins,** and nothing that a plugin does without a person works on this server, because [that needs local access](manage-agents.md#let-plugins-work-without-a-person). For all of it, run the Agent where T3 Code runs.

When that is not possible, start it in the network of the T3 Code server's container:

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

The Agent requests enrollment and waits until a service owner approves it on the [**Servers** page](manage-agents.md#2-approve-the-agent-on-the-controller). A new container keeps the approval, because it is in the volume.

## Check it, and trust it in Desktop

After half a minute, this says `healthy`:

```sh
docker inspect --format '{{.State.Health.Status}}' kiroshi
```

For a Controller on another computer, Desktop shows the fingerprint of its key when you enter the address. Compare it with this one before you trust it:

```sh
docker exec kiroshi-controller kiroshi fingerprint --state /var/lib/kiroshi
```

If the container does not start, `docker logs kiroshi` says why.
