---
title: Update a Controller in a Dev Container from 0.6.1
product: kiroshi
order: 18
---

# Update a Controller in a Dev Container from 0.6.1

This page updates a Controller that the Dev Container Feature runs, also in [combined mode](devcontainer.md#combined-mode-personal-standalone-development-container). For a Dev Container that runs only an Agent, see [Update an Agent](manage-agents.md#in-a-dev-container). Read [what changes and what to do first](upgrade-and-rollback.md) before you start. If you run 0.6.0, write `0.6.0` wherever this page says `0.6.1`.

## 1. Keep a rebuild from updating

A rebuild installs the newest Kiroshi, which would update the Controller before you have a backup. In `devcontainer.json`, add `"version": "0.6.1"` to the options of the Kiroshi Feature. Do this before you rebuild for any reason, such as to remove a variable. You do not need to rebuild now.

## 2. Back up

In a terminal of the container, as the development user:

```sh
sudo /command/s6-svc -wD -d /run/service/kiroshi &&
test ! -e ~/kiroshi-state-0.6.1 &&
cp -a /var/lib/kiroshi ~/kiroshi-state-0.6.1 &&
test -s ~/kiroshi-state-0.6.1/identity/signing-key.pem &&
diff -r /var/lib/kiroshi ~/kiroshi-state-0.6.1 &&
echo "The backup is complete."
```

Go on only when you read **The backup is complete.** The command writes over no earlier backup. Otherwise start the service again with `sudo /command/s6-svc -u /run/service/kiroshi`, and nothing has changed.

A rebuild deletes this copy. To keep it, copy it out on the machine that runs Docker, where `<container>` is the name of the Dev Container in `docker ps` and `vscode` its development user. It holds your signing key and credentials, so keep it private and out of Git.

```sh
docker cp <container>:/home/vscode/kiroshi-state-0.6.1 .
```

## 3. Update

In the container again. `kiroshi-update` leaves a stopped service stopped, so the second line starts it:

```sh
kiroshi-update 0.7.0 &&
sudo /command/s6-svc -u /run/service/kiroshi
```

After a few seconds, check that the running version is `0.7.0`:

```sh
kiroshi-update --status
```

In combined mode, this also updated the local Agent. Now set `"version": "0.7.0"` in `devcontainer.json`. With the old value, a rebuild would start 0.6.1 on what 0.7.0 saved.

## Next

[Update the Agent on every server](manage-agents.md#update-an-agent) that runs one separately. Agents of Kiroshi 0.8.0 or later in Dev Containers update [from the Controller's page](manage-agents.md#from-the-controller), and the others one server at a time.

## Go back to 0.6.1

If you rebuilt since the backup, first copy it back in on the machine that runs Docker, and give it to the development user:

```sh
docker cp kiroshi-state-0.6.1 <container>:/home/vscode/ &&
docker exec -u root <container> chown -R vscode: /home/vscode/kiroshi-state-0.6.1
```

Then, in the container, put the backup in place of the state and start 0.6.1 on it. What people and plugins saved since the backup is lost. The backup stays.

```sh
sudo /command/s6-svc -wD -d /run/service/kiroshi &&
test -s ~/kiroshi-state-0.6.1/identity/signing-key.pem &&
find /var/lib/kiroshi -mindepth 1 -delete &&
cp -a ~/kiroshi-state-0.6.1/. /var/lib/kiroshi/ &&
diff -r ~/kiroshi-state-0.6.1 /var/lib/kiroshi &&
kiroshi-update 0.6.1 &&
sudo /command/s6-svc -u /run/service/kiroshi
```

Set `"version": "0.6.1"` in `devcontainer.json` again, so that a rebuild does not update it. In combined mode, the local Agent went back with the Controller.

Then [take the Agent back to 0.6.1](manage-agents.md#take-an-agent-back-to-061) on every server where you updated it. Until then, plugins may not work there.

If a plugin provided tools, open **Settings → Tools** in T3 Code on each affected server. Beside `kiroshi`, choose **Remove** and confirm **Remove**. This clears the old entry that can say **Failed to start in Claude**.
