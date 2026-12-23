# Kiroshi Agents

A Kiroshi Agent is a long-running Kiroshi instance that runs alongside one T3 Code server and connects outbound to a single Kiroshi Controller over `/ws/agent` on the Controller's origin. The Controller continues to serve the signed frontend to Desktop from one stable address while Agents start, stop, restart, reconnect, or are replaced. Enrolling an Agent is separate from a user pairing a T3 Code server and grants no user access on its own.

## Standalone Agent setup

Each Agent runs alongside one T3 Code server it reaches locally and needs no inbound listening port, frontend build, signing identity, or OIDC settings.

1. As a signed-in service owner, create a single-use, expiring enrollment code on the Controller:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/agents/enrollment-codes \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{"name":"Server A","ttlSeconds":600}'
```

2. Start the Agent alongside its T3 Code server with a private state folder, the Controller's origin, the local T3 Code server URL, and a secret source for the enrollment code (such as `--agent-enroll-code-file` pointing to a mode-600 file, `--agent-enroll-code-command`, `--agent-enroll-code-stdin`, or an OpenBao/Vault source in YAML). Pass `--agent-ca-cert` when the Controller uses a private certificate authority:

```sh
node packages/service/bin/kiroshi-service.mjs agent \
  --state ~/.kiroshi/agent-a \
  --agent-controller https://kiroshi.lan:8443 \
  --agent-server http://127.0.0.1:3773 \
  --agent-enroll-code-file /etc/kiroshi/enroll.code \
  --agent-ca-cert /etc/kiroshi/ca.pem
```

The Agent generates an Ed25519 key pair in `<state>/agent-key.pem` (mode 600), reads its T3 Code server's public descriptor at `/.well-known/t3/environment`, enrolls at `/ws/agent`, pins the Controller's Ed25519 identity key (`<controller-state>/identity/controller-key.pem`), and prints `agent-enrolled` with its `agentId` and `SHA256:...` fingerprint. You can inspect the same fingerprint later with:

```sh
node packages/service/bin/kiroshi-service.mjs fingerprint --state ~/.kiroshi/agent-a
```

3. Compare the fingerprint printed by the Agent with the pending record shown by `GET /api/v1/agents` (`Kiroshi-Api-Version: 1.0`), then approve it as a service owner:

```sh
curl -sS -X POST https://kiroshi.lan:8443/api/v1/changes \
  -H "Kiroshi-Api-Version: 1.0" \
  -H "Authorization: Bearer <owner-session>" \
  -H "Content-Type: application/json" \
  -d '{"change":{"kind":"agent.approve","agentId":"agent-1"}}'
```

4. After approval, the Agent authenticates with its private key, verifies the Controller's pinned identity key, reconciles, and reports `server_unconfirmed` until a user pairs that server through the Agent via `POST /api/pairings`. Because the public descriptor needs no credentials, the Agent confirms its server only through an authenticated RPC connection with a stock client session it holds.

### Standalone Agent options

| Option | Variable | Meaning |
| --- | --- | --- |
| `--state` / `--agent-state` | `KIROSHI_STATE` / `KIROSHI_AGENT_STATE` | Private folder for the Agent's key pair, pinned Controller identity, pairing credentials, and pending reports. Required. |
| `--agent-controller` | `KIROSHI_AGENT_CONTROLLER` | Controller origin (`https://`, or `http://` only on loopback). Required. |
| `--agent-server` | `KIROSHI_AGENT_SERVER` | Local T3 Code server URL this Agent runs alongside. Required. |
| `--agent-enroll-code-file` / `-command` / `-vault-*` / `-stdin` | `KIROSHI_AGENT_ENROLL_CODE_*` | Secret source for the single-use enrollment code on initial enrollment (never a literal CLI flag; never logged). |
| `--agent-ca-cert` | `KIROSHI_AGENT_CA_CERT` | PEM CA certificate used to verify a private HTTPS Controller. |
| `--enroll-only` | | Enroll, write the Agent's identity record, and exit 0 without opening a persistent connection. |

Both the Controller and Agents share a fixed 15-second Agent protocol heartbeat interval; three missed heartbeats end the connection.

## Combined mode

Combined mode runs the Controller and one local Agent in the same installation alongside a T3 Code server by passing `--agent-server <url>` to `kiroshi-service serve` (with `--oidc-issuer` configured). The local Agent keeps its own private store (`--agent-state`, defaulting to `<state>/agent`), enrolls with a single-use code over the Controller's loopback `/ws/agent` endpoint, waits for service owner approval, requires its T3 Code server to be confirmed through a pairing, and passes through the same authentication, reconciliation, and revocation checks as a separate Agent. If the local T3 Code server is unavailable when combined mode starts with `agent.enroll-code` configured, the Controller stays up serving its signed frontend and API while the local Agent retries enrollment with capped exponential backoff until the server is reachable. Because both roles run under the same operating system account, the local Agent reports `["controller", "agent"]` in its reach during reconciliation. A Controller in combined mode also accepts separate remote Agents.

To enroll the local Agent before starting combined mode (or on a running Controller without auto-approving it):

```sh
node packages/service/bin/kiroshi-service.mjs agent \
  --state ~/.kiroshi/service/agent \
  --agent-controller http://127.0.0.1:3780 \
  --agent-server http://127.0.0.1:3773 \
  --agent-enroll-code-file /etc/kiroshi/enroll.code \
  --enroll-only
```

Then run `kiroshi-service serve` with `--agent-server http://127.0.0.1:3773` (or pass `--agent-enroll-code-file` / configure `agent.enroll-code` in YAML directly on startup) and approve the pending Agent through `POST /api/v1/changes`.

## Agent-held pairings

When a server has an approved Agent, `POST /api/pairings` routes the pairing token to that connected, reconciled Agent (even before readiness, while `server_unconfirmed`). The Agent exchanges the token at its configured local T3 Code server using `@wyrd-company/t3code-lib` with a fresh DPoP proof key, reads the authenticated `environmentId`, `sessionId`, and `tokenExpiry`, and keeps the credential privately in `<agent-state>/credentials/`. The Controller holds only the pairing record without any credential.

- **Identity mismatch:** If the authenticated connection reports a different `environmentId`, the Agent ends the new session in strict 4-step order (`stop_requests`, `stop_renewal`, `close_transports`, `delete_credentials`), reports `identity_mismatch` with both identities and the `DeletionAck`, and the Controller records the ended session in `GET /api/v1/sessions`.
- **Replacing a direct pairing:** If a user previously paired the server directly with the Controller before an Agent was approved, pairing again through the approved Agent replaces the direct pairing, deletes the Controller's direct credential in 4-step order, records that session `deleted`, and moves custody to the Agent.
- **Definitive rejection vs outage:** A closed RPC connection, timeout, or transient server failure leaves the pairing held and reports `server_unavailable` while the Agent retries. Only a completed HTTP 401 `auth_invalid` naming `session_expired` or `session_revoked` (using the same bounded classification helper as the Controller) ends the pairing via `session_rejected` -> `end_pairing` -> `pairing_ended`.
- **Confirming-session removal:** When an Agent holds multiple pairings and one ends, another held pairing's open authenticated connection keeps the server `confirmed`. When the last held pairing ends, the Agent reports `server_unconfirmed`.

## Recovery, replacement, and revocation

- **Agent restart or network outage:** While an Agent is stopped or disconnected (including after three missed heartbeats), the Controller reports `agent_disconnected`, ends affected thread subscriptions with `connection_lost`, and leaves other Agents and Desktop's signed frontend unaffected. When the Agent restarts with its retained state, it reconnects with capped exponential backoff using the same Ed25519 key, verifies the Controller's pinned identity key, delivers any pending reports and deletion acknowledgements, executes any `endPairings` removed while offline before reporting `reconciled`, and reconfirms its server from its persisted pairings.
- **Server identity change:** If an Agent's authenticated connection reports a different `environmentId`, the Agent reports `server_changed` and active thread subscriptions end with `server_lost`. A service owner can approve the new identity with `POST /api/v1/changes` (`{"change":{"kind":"agent.identity","agentId":"…","environmentId":"…"}}`), which ends pairings for the old server, reconnects and reconciles the Agent on the new identity, and leaves it `server_unconfirmed` until a new pairing confirms the new server.
- **Agent replacement:** If an Agent loses its state, enroll a new Agent alongside the same T3 Code server and approve it with `agent.approve`. In one revision, the Controller revokes the previous Agent, moves its tags and direct bindings to the replacement, and records the previous Agent's pairings as `deletion_unconfirmed` (upgrading to `deleted` if the old Agent was connected and acknowledged `revoke`). Users pair again through the new Agent.
- **Agent revocation:** Revoke an Agent with `POST /api/v1/changes` (`{"change":{"kind":"agent.revoke","agentId":"…"}}`). If connected, the Controller sends `revoke`, waits a bounded interval for `pairing_ended` acknowledgements, closes the connection, and removes the Agent's public key from the accepted set. If disconnected, its pairings remain visible as `deletion_unconfirmed` in `GET /api/v1/sessions` until an owner revokes them on the T3 Code server (`t3 auth session revoke <sessionId>`) and records `POST /api/v1/sessions/mark-revoked`. Reconnecting with a revoked Agent fails with `authentication_failed` (`revoked`) and never restores access or affects other Agents.

## Private state layout

| Role | Path | Holds |
| --- | --- | --- |
| Controller | `<state>/identity/controller-key.pem` | Controller's Ed25519 identity key (mode 600), kept beside the frontend signing key. |
| Controller | `<state>/controller/agents.json` | Agent records, tags, revision, acknowledged state, and pending offline `endPairings`. |
| Controller | `<state>/controller/enrollment-codes.json` | SHA-256 digests, expiry, and single-use flags of enrollment codes (never raw codes). |
| Agent | `<agent-state>/agent-key.pem` | Agent's Ed25519 private key (mode 600). |
| Agent | `<agent-state>/identity.json` | Enrolled `agentId`, fingerprint, pinned `controllerKey`, `controllerOrigin`, and approved `environmentId`. |
| Agent | `<agent-state>/pairings.json` | Metadata for pairings held by this Agent (no credentials). |
| Agent | `<agent-state>/credentials/<pairing>.json` | Private per-pairing stock access token and DPoP proof key (mode 600 in mode-700 folder). |
| Agent | `<agent-state>/pending-deletions.json` | Completed `DeletionAck` records not yet acknowledged by the Controller during reconciliation. |
