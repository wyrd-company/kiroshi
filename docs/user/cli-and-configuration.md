---
title: CLI and configuration reference
product: kiroshi
order: 11
---

# CLI and configuration reference

The `@wyrd-company/kiroshi` npm package installs two identical entry points: `kiroshi` and `kiroshi-service`. Configuration loads from CLI flags and environment variables; CLI flags always take precedence over environment variables, and no flag or environment variable carries a raw OIDC client secret (use a mode-`0600` secret file).

## Commands

| Command | Purpose |
| --- | --- |
| `kiroshi run [--role combined\|controller\|agent] --state <dir> [options...]` | Start Kiroshi in the selected role (`combined` default, `controller`, or `agent`) |
| `kiroshi serve --state <dir> [options...]` | Run the Kiroshi Controller (and optional local Agent via `--agent-server`) |
| `kiroshi agent --state <dir> --controller <origin> --server <url> [options...]` | Run a standalone Kiroshi Agent beside one T3 Code server |
| `kiroshi supervise start\|run\|stop\|status --state <dir> [options...] [-- <args...>]` | Supervise a single Kiroshi instance with atomic lock and bounded crash restarts |
| `kiroshi mcp-adapter --controller <origin> --adapter-id <id> [options...]` | Run the local Codex MCP stdio adapter bound to `T3CODE_THREAD_ID` |
| `kiroshi mcp-adapter store-registration --adapter-id <id> [--keychain <file>] [--token-file <file>]` | Store an adapter `kadapter_` token in the OS keychain or mode-`0600` file |
| `kiroshi fingerprint --state <dir>` | Print the Controller signing fingerprint or Agent Ed25519 fingerprint |
| `kiroshi status --state <dir>` | Show active and retained `knownGood` builds in the state directory |
| `kiroshi version [--json]` | Show installed version, bundled frontend provenance, and license notices |

## Controller and combined-mode options

| CLI flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--role` | `KIROSHI_ROLE` | `combined` | Service role for `run` and `supervise`: `combined`, `controller`, or `agent` |
| `--state` | `KIROSHI_STATE` | Required | Private directory (mode `0700`) for keys, builds, and Controller state |
| `--build` | `KIROSHI_BUILD` | Bundled frontend | Path to a frontend build folder with `index.html`; omit to serve the active or bundled build |
| `--rollback` | — | `false` | Reactivate the retained `knownGood` build instead of the active build |
| `--origin` | `KIROSHI_ORIGIN` | `http://127.0.0.1:3780` | External origin Desktop uses (loopback or private HTTPS host only) |
| `--listen` | `KIROSHI_LISTEN` | Origin host and port | Local `host:port` to bind |
| `--tls-cert`, `--tls-key` | `KIROSHI_TLS_CERT`, `KIROSHI_TLS_KEY` | Unset | PEM certificate and private key paths for direct HTTPS |
| `--plugin-bundles` | `KIROSHI_PLUGIN_BUNDLES` | Unset | Optional folder of approved static plugin browser bundles served signed under `/plugins/` |
| `--oidc-issuer` | `KIROSHI_OIDC_ISSUER` | Unset | OpenID Connect issuer URL (`https://`, or loopback `http://` for local testing); enables sign-in |
| `--oidc-client-id` | `KIROSHI_OIDC_CLIENT_ID` | Required with issuer | Registered OpenID Connect client ID |
| `--oidc-client-secret-file` | `KIROSHI_OIDC_CLIENT_SECRET_FILE` | Unset | Mode-`0600` file holding confidential client secret (omit for public PKCE clients) |
| `--oidc-redirect-uri` | `KIROSHI_OIDC_REDIRECT_URI` | `<origin>/oauth/callback` | Registered OpenID Connect callback URI |
| `--owners` | `KIROSHI_OWNERS` | `[]` | JSON array of service-owner OIDC subjects (`sub` claims) |
| `--pairing-origins` | `KIROSHI_PAIRING_ORIGINS` | `[]` (shared) | JSON array of allowed direct-pairing server origins (`http://` or `https://`) |
| `--session-ttl` | `KIROSHI_SESSION_TTL` | `43200` | Kiroshi session lifetime in seconds (12 hours default) |
| `--agent-server` | `KIROSHI_AGENT_SERVER` | Unset | Local T3 Code server URL for the local Agent in combined mode |
| `--agent-state` | `KIROSHI_AGENT_STATE` | `<state>/agent` | Private state folder for the local Agent in combined mode |
| `--agent-enroll-code`, `--agent-enroll-code-file` | `KIROSHI_AGENT_ENROLL_CODE`, `KIROSHI_AGENT_ENROLL_CODE_FILE` | Unset | Single-use enrollment code (or mode-`0600` file) for the local Agent |

## Standalone Agent options

| CLI flag | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--state` | `KIROSHI_AGENT_STATE` | Required | Private directory (mode `0700`) for the Agent key pair, identity, and pairing credentials |
| `--controller` | `KIROSHI_CONTROLLER_ORIGIN` | Required | Controller origin (`https://`, or loopback `http://`) |
| `--server` | `KIROSHI_SERVER_URL` | Required | Local T3 Code server URL managed by this Agent |
| `--enroll-code`, `--enroll-code-file` | `KIROSHI_ENROLL_CODE`, `KIROSHI_ENROLL_CODE_FILE` | Unset | Single-use enrollment code or mode-`0600` file for initial enrollment |
| `--ca-cert` | `KIROSHI_CA_CERT` | Unset | Private CA PEM bundle used to verify a private HTTPS Controller |
| `--enroll-only` | — | `false` | Complete enrollment, persist `identity.json`, and exit `0` |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Clean shutdown (`SIGTERM`/`SIGINT`) or command succeeded |
| `2` | Invalid CLI options, disallowed origin, or missing required configuration |
| `3` | Startup verification failed (state permissions, key, build integrity, certificate, or listener bind) |
