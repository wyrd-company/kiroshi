---
title: Use MCP tools and Codex adapters
product: kiroshi
order: 4
---

# Use MCP tools and Codex adapters

The Kiroshi Controller exposes explicitly registered plugin tools over a Model Context Protocol (MCP) Streamable HTTP endpoint at `/mcp` and ships a local stdio adapter (`kiroshi mcp-adapter`) that binds Codex tool calls to user-approved thread sessions.

## Prerequisites

- A running Kiroshi Controller with OpenID Connect sign-in configured.
- At least one installed, trusted, bound, enabled, and user-granted plugin whose backend operation declares a `tool: { name, target }` object.

## Call `/mcp` directly over HTTP

Send JSON-RPC 2.0 `POST` requests to `<controller-origin>/mcp` with `Authorization: Bearer <token>` and `Content-Type: application/json`:

```sh
curl -sS -X POST http://127.0.0.1:3780/mcp \
  -H "Authorization: Bearer <session-token>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Replace `<session-token>` with a Kiroshi user session (`kiroshi_`) or an approved thread session (`kthread_`).

- Each registered tool is named `<pluginId>__<tool.name>`.
- A user session (`kiroshi_`) sees only context-free Controller tools (`thread: "none"`, `tool.target: "controller"`).
- An approved thread session (`kthread_`) sees only the usable tools approved for that exact `(userId, environmentId, threadId)` scope.
- Every call here counts as an agent's, also one with a user session. A plugin's connection that serves only people refuses it, as [Check who began a call to your service](signed-calls.md#what-it-means-that-a-person-began-a-call) describes.

## Bind Codex with the local stdio adapter

The local stdio adapter runs beside Codex on a T3 Code server host, speaks MCP JSON-RPC 2.0 over stdin/stdout, and authenticates to the Controller without passing credentials in process arguments or model inputs.

1. Register an adapter for one paired server using your signed-in Kiroshi user session (`POST /api/adapters` with `{ "name": "<label>", "environmentId": "<env-id>" }`). The Controller returns a `kadapter_` token once.
2. Store the registration token in the OS keychain (or a strict mode-`0600` file via `--mcp-adapter-keychain`):

```sh
printf '%s\n' "$KIROSHI_ADAPTER_TOKEN" | \
  kiroshi mcp-adapter store-registration \
  --mcp-adapter-adapter-id "<adapter-id>" \
  --mcp-adapter-keychain ~/.kiroshi/codex-keychain.json
```

3. Start the adapter with `T3CODE_THREAD_ID` set. When no cached thread session exists, `--request-tools` submits a request for your explicit approval and waits to claim the resulting `kthread_` credential:

```sh
T3CODE_THREAD_ID="<thread-id>" \
  kiroshi mcp-adapter \
  --mcp-adapter-controller http://127.0.0.1:3780 \
  --mcp-adapter-adapter-id "<adapter-id>" \
  --mcp-adapter-keychain ~/.kiroshi/codex-keychain.json \
  --request-tools '[{"pluginId":"example.codex","tool":"inspect-thread"}]' \
  --mcp-adapter-ttl 15m
```

`--mcp-adapter-ttl` is how long the thread session lasts. It can be 12 hours at most, or [`session-ttl`](cli-and-configuration.md) when you set that to less.

4. Approve the pending request as the owning user through `GET /api/thread-sessions/requests` and `POST /api/thread-sessions/requests/<requestId>/approve`.
5. Rotate a still-valid thread session without extending its approved expiry time:

```sh
T3CODE_THREAD_ID="<thread-id>" \
  kiroshi mcp-adapter \
  --mcp-adapter-controller http://127.0.0.1:3780 \
  --mcp-adapter-adapter-id "<adapter-id>" \
  --mcp-adapter-keychain ~/.kiroshi/codex-keychain.json \
  --renew --renew-only
```

## Verify the setup

Run `tools/list` through `/mcp` or your Codex client and confirm only usable approved tools appear. Changing `T3CODE_THREAD_ID` or revoking the session (`DELETE /api/thread-sessions/<sessionId>`) blocks reuse immediately and requires fresh user approval.
