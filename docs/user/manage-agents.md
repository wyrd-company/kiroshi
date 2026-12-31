---
title: Enroll and manage Kiroshi Agents
product: kiroshi
order: 8
---

# Enroll and manage Kiroshi Agents

A Kiroshi Agent runs alongside one T3 Code server and connects outbound to a single Kiroshi Controller over `/ws/agent`. Enrolling an Agent gives nobody access to the server. T3 Code connects each person's own access when a plugin of theirs [runs there](use-plugins.md#plugins-that-run-on-your-t3-code-servers).

## 1. Start the Agent

Run the Agent where T3 Code runs, under the same service account with the same `T3CODE_HOME` and `t3` on its path. T3 Code needs access to the Agent's Node.js command, script and private socket. See [Use plugin tools in a thread](agent-tools.md#on-the-server) for details.

Start the Agent with the Controller's address and the local server URL.

```sh
kiroshi agent \
  --agent-controller https://kiroshi.lan:8443 \
  --agent-server http://127.0.0.1:3773
```

- **Private certificate authority:** add `--agent-ca-cert <pem>` when the Controller's certificate comes from one.
- **State directory:** the Agent keeps its key and enrollment in `$XDG_STATE_HOME/kiroshi/agent`, or `~/.local/state/kiroshi/agent` by default. Choose another with `--state <dir>`. Each Agent on a machine needs its own.

The Agent creates an Ed25519 key pair in `<state>/agent-key.pem` (mode `0600`), asks the Controller to enroll it, pins the Controller's identity key, and prints `agent-enrolled` with its `SHA256:...` fingerprint and the page where an owner approves it. It then waits, with no access to plugins or users' sessions. You can print the fingerprint again with `kiroshi fingerprint`, adding `--state <dir>` if you chose a state directory.

## 2. Approve the Agent on the Controller

1. As a service owner, open **Servers** on the Controller. Requests to join appear at the top, with the fingerprint of each Agent.
2. Compare the fingerprint with the one the Agent printed where it runs. Reject requests you do not recognize. Anyone who can reach the Controller can ask to join using any server name.
3. Select **Approve** next to the server name. Review which plugins will run on the server and what their code can read. If the request replaces an Agent, approving it also ends the old Agent's pairings, and T3 Code connects the people who use it again.
4. Select **Approve server**. The Agent can confirm its server through its own session before anyone pairs. **Ready for plugins** means no plugin needs this server yet. Select the server row to see its fingerprint and runtime. If **Not paired yet** stays on the page, check the Agent's local access. When the Agent shares only the network, a person can still [connect through a plugin](use-plugins.md#when-a-server-cannot-be-connected).

![Servers with a waiting request at the top and the fingerprint to compare](assets/controller-servers.png)

### Let a rejected server ask again

Under **Rejected requests**, find the server by its fingerprint. Choose **Allow it to ask again** and confirm. A running Agent tries once a minute. When the request returns, compare the fingerprint and review access before approving. A server you removed after approval needs a new Agent identity.

![Allowing another request from lab-pc still requires approval](assets/controller-server-retry.png)

To approve through the API instead, read the pending Agent from `GET /api/v1/agents`, compare its fingerprint, and submit:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/v1/changes \
  -H "Kiroshi-Api-Version: 1.1" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{"change":{"kind":"agent.approve","agentId":"<agent-id>"}}'
```

When plugins run everywhere, the answer is `confirmation_required` and lists what their code can read on this server. Review it, and send the request again with that list as `confirm`.

After approval, `server_unconfirmed` means neither the Agent's own session nor a pairing has confirmed the server yet. A pairing lets a person use plugins there. Only the Agent's own session can serve a thread without a person.

When the Agent reconnects, it removes local packages for plugins that stopped running on that server and removes old versions of plugins that updated while it was offline.

## Update an Agent

Update the Controller first, then the Agent on every server, one by one. An Agent keeps its approval and connections and needs no backup. To see which servers still run an older version, open a server under **Servers** on the Controller. A combined installation updates its own Agent together with the Controller.

### With npm

Stop the Agent, install the new version, and start the Agent with the command that you used before:

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi@0.7.0
```

### In a container

For an Agent that you started as in [Separate Agent container](deploy-container.md#separate-agent-container):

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

If you started yours with other settings, use your own command and change only the version at its end.

### In a Dev Container

As the development user. The command restarts the running Agent on the new version:

```sh
kiroshi-update 0.7.0
```

A rebuild installs what the Feature's `version` option says, which is the newest version by default. If you stopped the service before, start it with `sudo /command/s6-svc -u /run/service/kiroshi`.

## Pair a server from a program

T3 Code pairs servers for people by itself. A program that signs in without T3 Code sends the request on its own:

1. On the T3 Code server's host, create a pairing link that allows what Kiroshi uses: `t3 auth pairing create --base-url <server URL> --scope orchestration:read --scope orchestration:operate`. The link works once and expires after five minutes.
2. Read the environment ID from `<server URL>/.well-known/t3/environment`.
3. Send both with the person's session to `POST /api/pairings`: `{ "link": "<link>", "environmentId": "<environment ID>" }`.

`GET /api/pairings` lists the person's pairings, and `DELETE /api/pairings/<environment ID>` ends one.

## 3. Tag, replace, or revoke an Agent

On **Servers**, open the menu beside a server and choose **Groups**. Enter group names separated by commas. Removing a name takes the server out of that group. When you add it to a group that runs plugins, review what their code can read before you confirm.

![Adding studio to the engineering group](assets/controller-server-groups.png)

When a server is gone, choose **Remove** from that menu. Review the affected plugins and confirm. This ends its pairings even if the server is offline. Its entry leaves **Servers** and its history stays in **Activity**. Under **Ended sessions**, mark a session revoked only after you revoke it on the T3 Code server or check that it is gone.

From a program, send changes to `POST /api/v1/changes`.

- **Tag Agents for policy bindings:** submit `{"change":{"kind":"agent.tags","agentId":"<agent-id>","tags":["linux","team-a"]}}` to `POST /api/v1/changes`.
- **Approve a server identity change:** if a host's T3 Code server environment ID changes, submit `{"change":{"kind":"agent.identity","agentId":"<agent-id>","environmentId":"<new-env-id>"}}`.
- **Replace a lost Agent:** enroll and approve a new Agent beside the same T3 Code server. In one revision, the Controller revokes the old Agent, moves its tags and direct bindings to the replacement, and records old pairings for cleanup.
- **Revoke an Agent:** submit `{"change":{"kind":"agent.revoke","agentId":"<agent-id>"}}`. If an Agent was offline during revocation, revoke its old sessions on the T3 Code server with `t3 auth session revoke <session-id>` and record them via `POST /api/v1/sessions/mark-revoked`. A revoked Agent needs a new state directory to enroll again.

## Verify the setup

Open **Servers** and look for **Connected** beside the server's name. Expand the server name to see the runtime and which plugins the Agent last confirmed. **Activity** records who approved a server, when they did so, and what they allowed its plugins to read.
