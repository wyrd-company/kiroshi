---
title: Update a personal container from 0.6.1
product: kiroshi
order: 16
---

# Update a personal container from 0.6.1

This page updates a Controller that you started as in [Personal loopback deployment](deploy-container.md#personal-loopback-deployment), with the container `kiroshi`. Read [what changes and what to do first](upgrade-and-rollback.md) before you start. If you run 0.6.0, write `0.6.0` wherever this page says `0.6.1`.

## 1. Back up

```sh
docker stop kiroshi &&
docker run --rm --volumes-from kiroshi:ro -v kiroshi-state-0.6.1:/backup busybox sh -c '
  test -z "$(ls -A /backup)" &&
  cp -a /var/lib/kiroshi/. /backup/ &&
  test -s /backup/identity/signing-key.pem &&
  diff -r /var/lib/kiroshi /backup &&
  echo "The backup is complete."'
```

Go on only when you read **The backup is complete.** The command writes over no earlier backup. Otherwise run `docker start kiroshi`, and nothing has changed. The backup is the volume `kiroshi-state-0.6.1`. It holds your signing key, so keep it private.

## 2. Update

The command below removes the container and starts a new one. **If you started yours with other settings, keep your own `docker run` command** and change only the version at its end.

```sh
docker pull ghcr.io/wyrd-company/kiroshi:0.7.0 &&
docker rm kiroshi &&
docker run -d --name kiroshi \
  -p 127.0.0.1:3780:3780 \
  -v kiroshi-state:/var/lib/kiroshi \
  -e KIROSHI_ROLE=controller \
  -e KIROSHI_ORIGIN=http://127.0.0.1:3780 \
  -e KIROSHI_LISTEN=0.0.0.0:3780 \
  ghcr.io/wyrd-company/kiroshi:0.7.0
```

After half a minute, check that the answer is `healthy`:

```sh
docker inspect --format '{{.State.Health.Status}}' kiroshi
```

## Next

[Update the Agent on every server](manage-agents.md#update-an-agent) that runs one separately. Agents of Kiroshi 0.8.0 or later in Dev Containers update [from the Controller's page](manage-agents.md#from-the-controller), and the others one server at a time.

## Go back to 0.6.1

This removes what 0.7.0 saved and puts the backup in its place. What people and plugins saved since the backup is lost. The backup stays. **If you started your container with other settings, use your own `docker run` command** here too, with the version `0.6.1` at its end.

```sh
docker stop kiroshi &&
docker run --rm --volumes-from kiroshi -v kiroshi-state-0.6.1:/backup:ro busybox sh -c '
  test -s /backup/identity/signing-key.pem &&
  find /var/lib/kiroshi -mindepth 1 -delete &&
  cp -a /backup/. /var/lib/kiroshi/ &&
  diff -r /backup /var/lib/kiroshi &&
  echo "The backup is in place."' &&
docker rm kiroshi &&
docker run -d --name kiroshi \
  -p 127.0.0.1:3780:3780 \
  -v kiroshi-state:/var/lib/kiroshi \
  -e KIROSHI_ROLE=controller \
  -e KIROSHI_ORIGIN=http://127.0.0.1:3780 \
  -e KIROSHI_LISTEN=0.0.0.0:3780 \
  ghcr.io/wyrd-company/kiroshi:0.6.1
```

Then [take the Agent back to 0.6.1](manage-agents.md#take-an-agent-back-to-061) on every server where you updated it. Until then, plugins may not work there.

If a plugin provided tools, open **Settings → Tools** in T3 Code on each affected server. Beside `kiroshi`, choose **Remove** and confirm **Remove**. This clears the old entry that can say **Failed to start in Claude**.
