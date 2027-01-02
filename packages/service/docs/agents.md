# Kiroshi Agents

A Kiroshi Agent is a long-running Kiroshi instance that runs alongside one T3 Code server and connects outbound to a single Kiroshi Controller over `/ws/agent` on the Controller's origin. The Controller continues to serve the signed frontend to Desktop from one stable address while Agents start, stop, restart, reconnect, or are replaced. Enrolling an Agent is separate from a user pairing a T3 Code server and grants no user access on its own.

## Standalone Agent setup

Each Agent runs alongside one T3 Code server it reaches locally and needs no inbound listening port, frontend build, signing identity, or OIDC settings. Run the Agent where T3 Code runs, under the same service account with the same `T3CODE_HOME` and `t3` on its path. T3 Code needs access to the Agent's Node.js command, script and private socket. See [Use plugin tools in a thread](../../../docs/user/manage-agents.md#let-plugins-work-without-a-person).

1. Start the Agent alongside its T3 Code server with the Controller's origin and the local T3 Code server URL. Pass `--agent-ca-cert` when the Controller uses a private certificate authority:

```sh
node packages/service/bin/kiroshi-service.mjs agent \
  --agent-controller https://kiroshi.lan:8443 \
  --agent-server http://127.0.0.1:3773 \
  --agent-ca-cert /etc/kiroshi/ca.pem
```

The Agent generates an Ed25519 key pair in `<state>/agent-key.pem` (mode 600), reads its T3 Code server's public descriptor at `/.well-known/t3/environment`, requests enrollment at `/ws/agent`, pins the Controller's Ed25519 identity key (`<controller-state>/identity/controller-key.pem`), and prints `agent-enrolled` with its `agentId`, `SHA256:...` fingerprint and the page where an owner approves it. You can inspect the same fingerprint later with:

```sh
node packages/service/bin/kiroshi-service.mjs fingerprint
```

2. As a service owner, open **Servers** on `<origin>/controller`, compare the fingerprint with the one the Agent printed, and select **Approve** or **Reject**. The API equivalent is `GET /api/v1/agents` and then:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/v1/changes \
  -H "Kiroshi-Api-Version: 1.0" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{"change":{"kind":"agent.approve","agentId":"agent-1"}}'
```

3. After approval, the Agent authenticates with its private key, verifies the Controller's pinned identity key and reconciles. It confirms the server identity over authenticated RPC using its own session or a pairing it holds. The public descriptor alone cannot confirm the server. When the Agent shares only the network, people can still pair through `POST /api/pairings`. Tools and thread calls without a person require the Agent's own session.

The Controller keeps at most 50 pending Agents and refuses more requests with `too_many_pending`, which an Agent started with `--retry-enroll` or under the supervisor retries. A repeated request with the same key returns the existing record, and a revoked Agent’s key is refused with `key_revoked`. On **Servers** an owner can let a rejected Agent ask again. It retries once a minute, proves it still holds the key and waits for approval. Removing an approved server or replacing its Agent permanently excludes that key.

### Standalone Agent options

| Option | Variable | Meaning |
| --- | --- | --- |
| `--state` / `--agent-state` | `KIROSHI_STATE` / `KIROSHI_AGENT_STATE` | Private folder for the Agent's key pair, pinned Controller identity, pairing credentials, and pending reports. Defaults to `$XDG_STATE_HOME/kiroshi/agent`, or `~/.local/state/kiroshi/agent`. Each Agent on a machine needs its own, so an Agent for a second server refuses to start on the default folder of the first, directly or under the supervisor. If a server moved to a new URL, move the folder and pass its new path with `--state`. |
| `--agent-controller` | `KIROSHI_AGENT_CONTROLLER` | Controller origin (`https://`, or `http://` only on loopback). Required. |
| `--agent-server` | `KIROSHI_AGENT_SERVER` | Local T3 Code server URL this Agent runs alongside. Required. |
| `--agent-ca-cert` | `KIROSHI_AGENT_CA_CERT` | PEM CA certificate used to verify a private HTTPS Controller. |
| `--enroll-only` | | Enroll, write the Agent's identity record, and exit 0 without opening a persistent connection. |

Both the Controller and Agents share a fixed 15-second Agent protocol heartbeat interval; three missed heartbeats end the connection.

## Combined mode

Combined mode runs the Controller and one local Agent in the same installation alongside a T3 Code server by passing `--agent-server <url>` to `kiroshi-service serve` (with `--oidc-issuer` configured). The local Agent keeps its own private store (`--agent-state`, defaulting to `<state>/agent`), requests enrollment over the Controller's loopback `/ws/agent` endpoint, waits for service owner approval, requires its T3 Code server to be confirmed through a pairing, and passes through the same authentication, reconciliation, and revocation checks as a separate Agent. If the local T3 Code server is unavailable when combined mode starts, the Controller stays up serving its signed frontend and API while the local Agent retries enrollment with capped exponential backoff until the server is reachable. Because both roles run under the same operating system account, the local Agent reports `["controller", "agent"]` in its reach during reconciliation. A Controller in combined mode also accepts separate remote Agents.

Approve the local Agent on **Servers** as you would any other.

## Agent-held pairings

When a server has an approved Agent, `POST /api/pairings` routes the pairing token to that connected, reconciled Agent (even before readiness, while `server_unconfirmed`). The Agent exchanges the token at its configured local T3 Code server using `@wyrd-company/t3code-lib` with a fresh DPoP proof key, reads the authenticated `environmentId`, `sessionId`, and `tokenExpiry`, and keeps the credential privately in `<agent-state>/credentials/`. The Controller holds only the pairing record without any credential.

- **Identity mismatch:** If the authenticated connection reports a different `environmentId`, the Agent ends the new session in strict 4-step order (`stop_requests`, `stop_renewal`, `close_transports`, `delete_credentials`), reports `identity_mismatch` with both identities and the `DeletionAck`, and the Controller records the ended session in `GET /api/v1/sessions`.
- **Replacing a direct pairing:** If a user previously paired the server directly with the Controller before an Agent was approved, pairing again through the approved Agent replaces the direct pairing, deletes the Controller's direct credential in 4-step order, records that session `deleted`, and moves custody to the Agent.
- **Definitive rejection vs outage:** A closed RPC connection, timeout, or transient server failure leaves the pairing held and reports `server_unavailable` while the Agent retries. Only a completed HTTP 401 `auth_invalid` naming `session_expired` or `session_revoked` (using the same bounded classification helper as the Controller) ends the pairing via `session_rejected` -> `end_pairing` -> `pairing_ended`.
- **Confirming-session removal:** The server remains `confirmed` while the Agent's own session or a remaining pairing confirms it. An Agent without its own session or any pairing reports `server_unconfirmed` until it can confirm the server again.

## Recovery, replacement, and revocation

- **Agent restart or network outage:** While an Agent is stopped or disconnected (including after three missed heartbeats), the Controller reports `agent_disconnected`, ends affected thread subscriptions with `connection_lost`, and leaves other Agents and Desktop's signed frontend unaffected. When the Agent restarts with its retained state, it reconnects with capped exponential backoff using the same Ed25519 key, verifies the Controller's pinned identity key, delivers any pending reports and deletion acknowledgements, executes any `endPairings` removed while offline before reporting `reconciled`, and reconfirms its server through its own session or its persisted pairings.
- **Update from the Controller:** An Agent that the Dev Container Feature runs reports `updateSupport: "devcontainer-feature"` when the Feature can take a release back, and accepts `agent_update` (protocol `1.7`) for the exact version the Controller runs. It runs `kiroshi-update --attempt-id <id> --stage-only <version>`, waits up to two minutes until no call, check, tool call, thread operation, pairing or assignment change is in progress, and then stops taking work and exits, so that s6 starts the staged release. Until then it gives up when the Controller cancels, the deadline passes or the connection is lost, and never restarts for that attempt later. The Feature's launcher keeps the release once it answered on `agent.sock` for five seconds, and otherwise starts the one before. `src/extensions/server-updates.mjs` decides on the Controller which server goes when. [The distribution design](../../../docs/technical-designs/service-distribution.yml) has the whole procedure.
- **Server identity change:** If an Agent's authenticated connection reports a different `environmentId`, the Agent reports `server_changed` and active thread subscriptions end with `server_lost`. A service owner can approve the new identity with `POST /api/v1/changes` (`{"change":{"kind":"agent.identity","agentId":"…","environmentId":"…"}}`), which ends pairings for the old server, reconnects and reconciles the Agent on the new identity, and leaves it `server_unconfirmed` until the Agent's own session or a new pairing confirms the new server.
- **Agent replacement:** If an Agent loses its state, enroll a new Agent alongside the same T3 Code server and approve it with `agent.approve`. In one revision, the Controller revokes the previous Agent, moves its tags and direct bindings to the replacement, and records the previous Agent's pairings as `deletion_unconfirmed` (upgrading to `deleted` if the old Agent was connected and acknowledged `revoke`). Users pair again through the new Agent.
- **Agent revocation:** Revoke an Agent with `POST /api/v1/changes` (`{"change":{"kind":"agent.revoke","agentId":"…"}}`). If connected, the Controller sends `revoke`, waits a bounded interval for `pairing_ended` acknowledgements, closes the connection, and removes the Agent's public key from the accepted set. If disconnected, its pairings remain visible as `deletion_unconfirmed` in `GET /api/v1/sessions` until an owner revokes them on the T3 Code server (`t3 auth session revoke <sessionId>`) and records `POST /api/v1/sessions/mark-revoked`. Reconnecting with a revoked Agent fails with `authentication_failed` (`revoked`) and never restores access or affects other Agents.

## Private state layout

| Role | Path | Holds |
| --- | --- | --- |
| Controller | `<state>/identity/controller-key.pem` | Controller's Ed25519 identity key (mode 600), kept beside the frontend signing key. |
| Controller | `<state>/controller/agents.json` | Agent records, tags, revision, acknowledged state, and pending offline `endPairings`. |
| Controller | `<state>/controller/server-updates.json` | The update of servers that runs or the last one, and the last attempt of each Agent. |
| Agent | `<agent-state>/last-version.json` | The Kiroshi version that last started on this state, which only explains a change in the log. |
| Agent | `<agent-state>/agent-key.pem` | Agent's Ed25519 private key (mode 600). |
| Agent | `<agent-state>/identity.json` | Enrolled `agentId`, fingerprint, pinned `controllerKey`, `controllerOrigin`, and approved `environmentId`. |
| Agent | `<agent-state>/pairings.json` | Metadata for pairings held by this Agent (no credentials). |
| Agent | `<agent-state>/credentials/<pairing>.json` | Private per-pairing stock access token and DPoP proof key (mode 600 in mode-700 folder). |
| Agent | `<agent-state>/pending-deletions.json` | Completed `DeletionAck` records not yet acknowledged by the Controller during reconciliation. |
