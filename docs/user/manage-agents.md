---
title: Connect your T3 Code servers
product: kiroshi
order: 8
---

# Connect your T3 Code servers

A Kiroshi Agent runs beside a T3 Code server, so that plugins can work there. It connects to the Controller by itself and opens no port. Approving it gives nobody access to the server: T3 Code connects each person with their own access when a plugin of theirs [runs there](use-plugins.md#plugins-that-run-on-your-t3-code-servers).

## 1. Start the Agent

Run the Agent where T3 Code runs, [with local access to it](#let-plugins-work-without-a-person), and give it the Controller's address and the server's local URL:

```sh
kiroshi agent \
  --agent-controller https://kiroshi.lan:8443 \
  --agent-server http://127.0.0.1:3773
```

- **Private certificate authority:** add `--agent-ca-cert <pem>` when the Controller's certificate comes from one.
- **State directory:** the Agent keeps its key and enrollment in `$XDG_STATE_HOME/kiroshi/agent`, or `~/.local/state/kiroshi/agent` by default. Choose another with `--state <dir>`. Each Agent on a machine needs its own.

The Agent prints `agent-enrolled` with its `SHA256:...` fingerprint and the page where an owner approves it. Then it waits. To see the fingerprint again, run `kiroshi fingerprint`, with `--state <dir>` if you chose a state directory.

## 2. Approve the Agent on the Controller

1. As a service owner, open **Servers** on the Controller. Requests to join stand at the top.
2. Compare the fingerprint with the one the Agent printed where it runs. Reject requests that you do not recognize, because anyone who can reach the Controller can ask to join under any name.
3. Choose **Approve** beside the server, and read which plugins will run on it, and which of them run code with the rights of the account that runs the Agent. A request that replaces an older Agent of the same server ends the older one.
4. Choose **Approve server**.

**Connected** means that plugins can run there, and **Ready for plugins** that none needs this server yet. When **Not paired yet** stays, the Agent has no [local access](#let-plugins-work-without-a-person), and the server is connected as soon as a person who has it in T3 Code uses a plugin there. Choose the row to see the fingerprint and the versions.

![Servers with a waiting request at the top and the fingerprint to compare](assets/controller-servers.png)

### Let a rejected server ask again

Under **Rejected requests**, find the server by its fingerprint, choose **Allow it to ask again** and confirm. A running Agent asks once a minute, and you approve it as above.

![Allowing another request from lab-pc still requires approval](assets/controller-server-retry.png)

## 3. Group servers, or remove one

A plugin can run on a whole group of servers. Open the menu beside a server, choose **Groups**, and enter the names of its groups with commas between them. When a group runs plugins already, the page says what their code can read on this server before you confirm.

![Adding studio to the engineering group](assets/controller-server-groups.png)

When a server is gone, choose **Remove** from that menu. This works while it is offline too, and its history stays in **Activity**. A server that you removed can only join again with a new state directory. Sessions that Kiroshi could not end on an offline server stand under **Ended sessions**: end them there with `t3 auth session revoke <session-id>`, then mark them.

## Let plugins work without a person

Some of what plugins do has no person: the tools of coding agents, what starts for a new thread, and the team's scheduled work. For that, the Agent opens a session of its own at the T3 Code server, with rights to read projects and threads and act in them. It can do so when it has local access:

- It runs as the same account as T3 Code, with the same data folder (`T3CODE_HOME`), and the command `t3` is on its `PATH`.
- T3 Code can start programs from the Agent's folder and reach its local socket. Two containers that share only a network cannot.

Without local access, people can use plugins on that server as before, through [their own connection](use-plugins.md#plugins-that-run-on-your-t3-code-servers).

When a plugin on the server has tools for coding agents, the Agent keeps one entry named `kiroshi` in T3 Code's **Settings → Tools**. Leave that name free. If you switch the entry off, it stays off. The Agent removes it when no plugin there has tools any more. T3 Code's own approval settings for a supervised thread apply to these tools as to any other.

## Update an Agent

Update the Controller first, then the Agents. An Agent keeps its approval and connections and needs no backup. **Servers** on the Controller says which ones are left, such as **Still on Kiroshi 0.8.0**. A combined installation updates its own Agent together with the Controller.

### From the Controller

Agents of Kiroshi 0.8.0 or later in Dev Containers update from the Controller. As a service owner, open **Servers** and choose **Update servers**, whose label says how many can. T3 Code and its threads keep running.

![The Servers page counts the servers that are on the Controller's release, above the list](assets/controller-server-updates.png)

1. **One server goes first.** It downloads the Controller's release while the one it has keeps working, and waits up to two minutes until no plugin works on it. Then its Agent restarts. Plugins on that server are away for a few seconds.
2. **The others follow, up to four at a time,** once the first one runs the new release and is connected again. If the first one fails, no other server is touched.

![One server goes first, and the others follow](assets/controller-server-updates.gif)

To update a single server, choose **Update to** with the version in the menu beside it. **Stop** spares every server that has not begun to restart. Press it a second time to stop waiting for those that do.

**When an update does not work,** the server keeps the release it had, and its row says why:

| The row says | What to do |
| --- | --- |
| **Went back to** the release before | The new release did not start there, and the server went back by itself. The container's log says why. |
| **Too busy to update** | A plugin worked for the whole two minutes. Update again when it is quieter. |
| **Update failed** | The release could not be downloaded or checked. Correct what the row names and update again. |
| **Update took too long** or **Update cut off** | The server was slow or lost its connection. The row shows the new release as soon as the server has it. Otherwise update again. |

A server that says **Update it once on the server itself** cannot be updated from here: it runs Kiroshi 0.7.0 or earlier, or runs its Agent in another way than the Dev Container Feature, or its container was built with an older Feature. Use one of the ways below. Rebuild a Dev Container once to get the Feature that can. An offline server is left out, and can be updated when it is back.

A rebuilt container starts the version of its image, which can be older. **Servers** then offers the update again.

### With npm

Stop the Agent, install the new version, and start the Agent with the command that you used before:

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@0.7.0
```

### In a container

For an Agent that you started as in [Separate Agent container](deploy-container.md#separate-agent-container). The command removes the container and starts a new one. **If you started yours with other settings, keep your own `docker run` command** and change only the version at its end.

```sh
docker pull ghcr.io/wyrd-company/kiroshi:0.7.0 &&
docker stop kiroshi-agent &&
docker rm kiroshi-agent &&
docker run -d --name kiroshi-agent \
  --network container:<t3-server-container> \
  -v kiroshi-agent-state:/var/lib/kiroshi \
  -v /etc/kiroshi/ca.pem:/tls/ca.pem:ro \
  -e KIROSHI_ROLE=agent \
  -e KIROSHI_AGENT_CONTROLLER=https://kiroshi.lan:8443 \
  -e KIROSHI_AGENT_SERVER=http://127.0.0.1:3773 \
  -e KIROSHI_AGENT_CA_CERT=/tls/ca.pem \
  ghcr.io/wyrd-company/kiroshi:0.7.0
```

### In a Dev Container

As the development user:

```sh
kiroshi-update 0.7.0
```

The command waits for no plugin: when one works on the server, it says so and changes nothing, and you run it again later. When the new version does not start, the one before runs again by itself. [Update Kiroshi](devcontainer.md#update-kiroshi) says what else it can do. In a container that was built before Kiroshi 0.8.0, the command restarts the Agent at once, and going back is up to you.

A rebuild installs what the Feature's `version` option says, which is the newest version by default. If you stopped the service before, start it with `sudo /command/s6-svc -u /run/service/kiroshi`.

### Take an Agent back to 0.6.1

An Agent of 0.7.0 is not made for a Controller of 0.6.1. After you [go back](upgrade-and-rollback.md#go-back), its server can say **Installing** or **Offline**, and plugins may not work there. Take the Agent back too, even when its server says **Connected**.

Follow the way above that fits, with `0.6.1` wherever it says `0.7.0`. Leave the Agent's state as it is, and the server is connected again at once. In a Dev Container, also set the Feature's `version` option to `0.6.1`, so that a rebuild does not update it.

If a plugin provided tools, open **Settings → Tools** in T3 Code on each affected server. Beside `kiroshi`, choose **Remove** and confirm **Remove**. This clears the old entry that can say **Failed to start in Claude**.

An Agent that you approved after the backup is unknown to the restored Controller, and its log says `unknown_key` or `bad_signature`. Give it an empty state and [approve it](#2-approve-the-agent-on-the-controller) once more:

- **With npm:** stop it, move its state directory away and start it again.
- **In a container:** run the command again with a new volume in place of `kiroshi-agent-state`.
- **In a Dev Container:** the state directory is a volume, so move what is in it:

```sh
mkdir ~/kiroshi-agent-old &&
sudo /command/s6-svc -wD -d /run/service/kiroshi &&
find /var/lib/kiroshi -mindepth 1 -maxdepth 1 -exec mv -t ~/kiroshi-agent-old {} + &&
sudo /command/s6-svc -u /run/service/kiroshi
```

## Do it from a program

A service owner sends each change to `POST /api/v1/changes`. To approve an Agent, read it from `GET /api/v1/agents`, compare its fingerprint, and send:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/v1/changes \
  -H "Kiroshi-Api-Version: 1.1" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{"change":{"kind":"agent.approve","agentId":"<agent-id>"}}'
```

When plugins run everywhere, the answer is `confirmation_required` and lists what their code can read on this server. Review it, and send the request again with that list as `confirm`.

| Change | What to send |
| --- | --- |
| Set the groups | `{"kind":"agent.tags","agentId":"<agent-id>","tags":["linux","team-a"]}` |
| Accept a T3 Code server with a new environment ID | `{"kind":"agent.identity","agentId":"<agent-id>","environmentId":"<new-environment-id>"}` |
| Remove the Agent | `{"kind":"agent.revoke","agentId":"<agent-id>"}` |
| Mark sessions that you ended yourself | `POST /api/v1/sessions/mark-revoked` |

### Update servers from a program

With `Kiroshi-Api-Version: 1.7`, a service owner sends `{}` to `POST /api/controller/update-servers`, or to `POST /api/controller/agents/<agent-id>/update` for one server. Both answer the update that began, and `GET /api/v1/agents` says how it goes: `rollout` for all of it, and the `updateState` of each Agent. `POST /api/controller/update-servers/cancel` stops it, and with `{"force":true}` waits for no server.

A program without an owner's session updates each server on the server itself. Read the Controller's version from `GET /healthz`, which needs no session, and run `kiroshi-update` with it, so that no Agent is ever newer than its Controller:

```sh
kiroshi-update "$(curl -fsS https://kiroshi.lan:8443/healthz | jq -r .version)"
```

The command exits with `0` once the Agent is connected and ready on that version, with `75` when it was busy and should be asked again later, with `3` when the version runs and its Agent is not ready yet, and with `1` when the version does not run.

### Pair a server from a program

T3 Code pairs servers for people by itself. A program that signs in without T3 Code sends the request on its own:

1. On the T3 Code server's host, create a pairing link that allows what Kiroshi uses: `t3 auth pairing create --base-url <server URL> --scope orchestration:read --scope orchestration:operate`. The link works once and expires after five minutes.
2. Read the environment ID from `<server URL>/.well-known/t3/environment`.
3. Send both with the person's session to `POST /api/pairings`: `{ "link": "<link>", "environmentId": "<environment ID>" }`.

`GET /api/pairings` lists the person's pairings, and `DELETE /api/pairings/<environment ID>` ends one.
