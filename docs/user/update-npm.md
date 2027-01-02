---
title: Update an npm installation from 0.6.1
product: kiroshi
order: 16
---

# Update an npm installation from 0.6.1

This page updates a Controller that you started as in [Get started](getting-started.md), with its state in `~/.kiroshi/service`. If you chose another directory with `--state`, use that one. Read [what changes and what to do first](upgrade-and-rollback.md) before you start. If you run 0.6.0, write `0.6.0` wherever this page says `0.6.1`.

## 1. Back up

Stop Kiroshi with `Ctrl+C` in its terminal, or with the service manager that runs it. Then copy its state:

```sh
test ! -e ~/.kiroshi/service-0.6.1 &&
cp -a ~/.kiroshi/service ~/.kiroshi/service-0.6.1 &&
test -s ~/.kiroshi/service-0.6.1/identity/signing-key.pem &&
diff -r ~/.kiroshi/service ~/.kiroshi/service-0.6.1 &&
echo "The backup is complete."
```

Go on only when you read **The backup is complete.** The command writes over no earlier backup. The backup is `~/.kiroshi/service-0.6.1`. It holds your signing key and credentials, so keep it private.

## 2. Update

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@0.7.0
```

Start Kiroshi with the command that you used before. From **Get started**, that is:

```sh
kiroshi run --role combined \
  --state ~/.kiroshi/service \
  --origin http://127.0.0.1:3780 \
  --oidc-issuer https://idp.example.com/realms/team \
  --oidc-client-id kiroshi \
  --owners '["<owner-subject>"]' \
  --agent-server http://127.0.0.1:3773
```

In a second terminal, check that the answer names version `0.7.0`:

```sh
curl -fsS http://127.0.0.1:3780/healthz
```

In combined mode, this also updated the local Agent.

## Next

[Update the Agent on every server](manage-agents.md#update-an-agent) that runs one separately. Agents of Kiroshi 0.8.0 or later in Dev Containers update [from the Controller's page](manage-agents.md#from-the-controller), and the others one server at a time.

## Go back to 0.6.1

Stop Kiroshi. Then put the backup in place of the state and install 0.6.1. What people and plugins saved since the backup is lost. The backup stays, and what 0.7.0 saved moves to `~/.kiroshi/service-0.7.0`.

```sh
test -s ~/.kiroshi/service-0.6.1/identity/signing-key.pem &&
test ! -e ~/.kiroshi/service-0.7.0 &&
mv ~/.kiroshi/service ~/.kiroshi/service-0.7.0 &&
cp -a ~/.kiroshi/service-0.6.1 ~/.kiroshi/service &&
diff -r ~/.kiroshi/service-0.6.1 ~/.kiroshi/service &&
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@0.6.1
```

The command does nothing when `~/.kiroshi/service-0.7.0` is there from an earlier try. If that try ended at `npm install`, the state is back, and you run that last line alone.

Start Kiroshi with the same command as before. In combined mode, the local Agent went back with it.

Then [take the Agent back to 0.6.1](manage-agents.md#take-an-agent-back-to-061) on every server where you updated it. Until then, plugins may not work there.

If a plugin provided tools, open **Settings → Tools** in T3 Code on each affected server. Beside `kiroshi`, choose **Remove** and confirm **Remove**. This clears the old entry that can say **Failed to start in Claude**.
