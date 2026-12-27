---
title: Enroll and manage Kiroshi Agents
product: kiroshi
order: 8
---

# Enroll and manage Kiroshi Agents

A Kiroshi Agent runs alongside one T3 Code server and connects outbound to a single Kiroshi Controller over `/ws/agent`. Enrolling an Agent is separate from user server pairing and grants no user access on its own.

## 1. Start the Agent

Start the Agent beside its local T3 Code server with the Controller's address and the local server URL:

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
3. Select **Approve** next to the server name. Review which plugins will run on the server and what their code can read. If the request replaces an Agent, approving it also ends the old Agent's pairings.
4. Select **Approve server**. Kiroshi connects within about 10 seconds. **Not paired yet** means its plugins wait for someone to pair the T3 Code server with Kiroshi.

![Servers with a waiting request at the top and the fingerprint to compare](assets/controller-servers.png)

To approve through the API instead, read the pending Agent from `GET /api/v1/agents`, compare its fingerprint, and submit:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/v1/changes \
  -H "Kiroshi-Api-Version: 1.1" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{"change":{"kind":"agent.approve","agentId":"<agent-id>"}}'
```

When plugins run everywhere, the answer is `confirmation_required` and lists what their code can read on this server. Review it, and send the request again with that list as `confirm`.

After approval, the Agent reconciles and reports `server_unconfirmed` until a user pairs that T3 Code server through the Agent via `POST /api/pairings`.

## 3. Tag, replace, or revoke an Agent

- **Tag Agents for policy bindings:** submit `{"change":{"kind":"agent.tags","agentId":"<agent-id>","tags":["linux","team-a"]}}` to `POST /api/v1/changes`.
- **Approve a server identity change:** if a host's T3 Code server environment ID changes, submit `{"change":{"kind":"agent.identity","agentId":"<agent-id>","environmentId":"<new-env-id>"}}`.
- **Replace a lost Agent:** enroll and approve a new Agent beside the same T3 Code server. In one revision, the Controller revokes the old Agent, moves its tags and direct bindings to the replacement, and records old pairings for cleanup.
- **Revoke an Agent:** submit `{"change":{"kind":"agent.revoke","agentId":"<agent-id>"}}`. If an Agent was offline during revocation, revoke its old sessions on the T3 Code server with `t3 auth session revoke <session-id>` and record them via `POST /api/v1/sessions/mark-revoked`. A revoked or rejected Agent cannot ask again with the same key; to enroll that host again, start the Agent with a new state directory.

## Verify the setup

Open **Servers** and look for **Connected** beside the server's name. To inspect the Agent's runtime or clean up ended pairings, open **Advanced** and choose **Groups of servers**. **Activity** records who approved a server, when they did so, and what they allowed its plugins to read.
