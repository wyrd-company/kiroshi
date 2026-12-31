# Kiroshi service

The Kiroshi service serves a [base Kiroshi](../../derivation/README.md) build to unmodified T3 Code Desktop as signed assets, the way Desktop's [custom frontend option](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/custom-frontends.md) expects from a development server. It keeps one signing key in its state, so Desktop keeps trusting it across restarts, and it serves a configuration asset that tells the frontend where the service is, without any credential.

Ordinary T3 Code work never depends on the service beyond these assets: Desktop keeps its own bridge, servers, sign-in and connections. The [frontend transitions](../../docs/technical-designs/frontend-transitions.yml) design describes what an open window does when the service stops, restarts, is promoted or rolled back.

When you configure an OpenID Connect provider, the service also signs users in to Kiroshi and pairs their T3 Code servers for extensions, as [Sign in and pair for extensions](#sign-in-and-pair-for-extensions) describes. Both are separate from every stock T3 Code credential, and stock work never needs them.

You need Node.js 26.15.1 or later. Serving the frontend needs no other package. Sign-in and pairing need the packages in [package.json](package.json): run `pnpm install --frozen-lockfile` in this folder first.

## Start it

Build Kiroshi for the Desktop release you run, as [Base Kiroshi](../../derivation/README.md#build-it) describes, then start the service with the build folder and a folder for its state:

```sh
node packages/service/bin/kiroshi-service.mjs serve \
  --state ~/.kiroshi/service --build <kiroshi dir>/source/apps/web/dist
```

It prints JSON lines. `ready` shows the origin, the signing fingerprint and the build it serves, and `listening` shows the address. The defaults serve `http://127.0.0.1:3780` to the Desktop on the same computer.

In Desktop, choose **View → Use Custom Frontend…** (on Linux and Windows, tap **Alt** to show the menu), enter the origin, such as `http://127.0.0.1:3780`, and choose **Trust and Use**. The window reloads into Kiroshi. Desktop remembers the choice and reconnects to the service on its own.

Kiroshi starts only in the Desktop release it was built from. In another release it shows both versions and offers **Restore Bundled Frontend**.

## Share it on a private network

A team service needs an HTTPS origin on a host Desktop accepts: a private network address, a `.lan`, `.local` or `home.arpa` name, or a Tailscale `.ts.net` name. Desktop refuses public hosts, and the service refuses to start with one. Give the address Desktop uses as `--origin` and the local address to listen on as `--listen`, with a certificate for that name:

```sh
node packages/service/bin/kiroshi-service.mjs serve --state /var/lib/kiroshi \
  --build <dist> --origin https://kiroshi.lan:8443 --listen 0.0.0.0:8443 \
  --tls-cert /etc/kiroshi/tls/cert.pem --tls-key /etc/kiroshi/tls/key.pem
```

Desktop must trust the certificate. A certificate from a public authority, such as the one `tailscale cert` issues for a `.ts.net` name, works as it is. A certificate from your own authority works once that authority is trusted on each Desktop computer. Behind a proxy that terminates TLS, such as `tailscale serve`, listen on plain HTTP and keep the HTTPS origin; the service checks that each request names that origin's host.

Outside loopback, Desktop shows **Trust this frontend server?** with a fingerprint. Compare it with the `fingerprint` in the `ready` line, or with:

```sh
node packages/service/bin/kiroshi-service.mjs fingerprint --state /var/lib/kiroshi
```

Choose **Trust and Use** only when they match.

## Configuration

Kiroshi loads runtime configuration in precedence order: built-in defaults, `/etc/kiroshi/config.yml`, `$XDG_CONFIG_HOME/kiroshi/config.yml` (or `~/.config/kiroshi/config.yml`), environment variables (`KIROSHI_*`, plus `BAO_ADDR`/`VAULT_ADDR` and `BAO_TOKEN`/`VAULT_TOKEN` for top-level `vault:`), and CLI flags. Pass `--config <file>` (`-c <file>`) or set `KIROSHI_CONFIG` to replace default file discovery. Use `kiroshi config validate` and `kiroshi config show` to validate and inspect the effective merged configuration with secrets redacted. See [configuration specification](../../docs/specifications/configuration.yml) and [CLI and configuration reference](../../docs/user/cli-and-configuration.md) for the complete schema and every derived field.

| Option | Variable | Meaning |
| --- | --- | --- |
| `--config`, `-c` | `KIROSHI_CONFIG` | Explicit YAML configuration file replacing default `/etc/kiroshi/config.yml` and user discovery. |
| `--state` | `KIROSHI_STATE` | The folder for the signing key and retained builds. Required. The service restricts it to its own account. |
| `--build` | `KIROSHI_BUILD` | A build folder with `index.html` at its root. The service copies it into its state and serves the copy. Omit it to serve the active or bundled build again. |
| `--rollback` | | Serve the known-good build instead, as described below. |
| `--origin` | `KIROSHI_ORIGIN` | The origin Desktop enters, with any forwarded port. Default `http://127.0.0.1:3780`. |
| `--listen` | `KIROSHI_LISTEN` | `host:port` to listen on. Default: the origin's host and port. |
| `--tls-cert`, `--tls-key` | `KIROSHI_TLS_CERT`, `KIROSHI_TLS_KEY` | PEM files for HTTPS. |
| `--plugin-bundles` | `KIROSHI_PLUGIN_BUNDLES` | A folder of approved plugin browser bundles, served signed below `/plugins/`. |
| `--oidc-issuer` | `KIROSHI_OIDC_ISSUER` | The OpenID Connect issuer users sign in to Kiroshi with. Setting it turns on sign-in and pairing. It must be `https`, or `http` on a loopback host. |
| `--oidc-client-id` | `KIROSHI_OIDC_CLIENT_ID` | The client ID the provider registered for this service. Required with `--oidc-issuer`. |
| `--oidc-client-secret-file` / `-command` / `-vault-*` / `-stdin` | `KIROSHI_OIDC_CLIENT_SECRET_*` | Secret source for a confidential client (`file`, OpenBao/Vault over HTTP(S) or `unix://`, `command`, YAML/env `value`, or one-shot stdin). Omit for a public client; never passed as a literal CLI flag. |
| `--oidc-redirect-uri` | `KIROSHI_OIDC_REDIRECT_URI` | The callback registered at the provider, whose path is `/oauth/callback`. Default: the origin followed by `/oauth/callback`. |
| `--owners` | `KIROSHI_OWNERS` | A JSON array of the service owners' subjects at the configured `--oidc-issuer`, such as `'["248289761001"]'`. Default: none. Owner grants match issuer and subject together. |
| `--pairing-origins` | `KIROSHI_PAIRING_ORIGINS` | A JSON array of bare `http://` or `https://` origins this Controller may pair with directly, such as `'["https://t3.example.lan:3773"]'`. Shared Controllers fail closed by default (empty list); personal loopback Controllers allow loopback servers (excluding self) by default plus any origins listed here. |
| `--session-ttl` | `KIROSHI_SESSION_TTL` | How long a Kiroshi session lasts from sign-in, with an explicit unit (`1s` to `30d`, default `30d`). A session of the page at `/controller` and a thread session last 12 hours at most. |

No CLI flag carries a literal secret; configure secrets via a mode-`0600` file, OpenBao/Vault (`http://`, `https://`, or `unix://`), a credential helper command, or `--<secret>-stdin`. The private signing key stays in `<state>/identity/signing-key.pem`, readable only by the service account; the service refuses to start if other accounts can read it. Back up the state folder: a lost key is a new identity, which every Desktop must approve again; [Recover a window](#recover-a-window) says how.

The frontend reads `/kiroshi-config.json`, signed like every asset:

```json
{ "kind": "kiroshi-service-configuration", "version": 1, "origin": "https://kiroshi.lan:8443",
  "apiUrl": "https://kiroshi.lan:8443/api/", "eventsUrl": "wss://kiroshi.lan:8443/ws",
  "signInRequired": false }
```

It names where the frontend reaches the service. With sign-in configured, `signInRequired` says whether people have to sign in before everything else, which is so while the setup of a required plugin comes first. It names no plugin, and an owner's change is in the next answer. `apiUrl` and `eventsUrl` are the options of the same names that the [Kiroshi client](../service-client/README.md) takes: the base the [service contract](../../docs/specifications/service-contract.yml)'s request paths are relative to, and the event WebSocket. Desktop never forwards `/api`, `/ws` or the other [backend paths](https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/shared/src/devProxy.ts#L2) as frontend assets, and the service answers them with an unsigned 404 there, as the stock development server does.

## What the service accepts and refuses

- A request with Desktop's challenge header gets a response signed with the service's key and the process's instance id. Desktop checks both, the status, the content type and the exact bytes, and refuses anything else, so a changed byte in transit reaches no window.
- Every request must name the origin's host. A page origin other than Desktop's `t3code://app` or the service's own gets 403.
- Without the challenge header, the service answers only `GET /healthz`, from any address, with its status, fingerprint and builds, and, with sign-in configured, the extension API below `/api/`, the Controller configuration web UI at `/controller`, the event WebSocket at `/ws` and the sign-in callback at `/oauth/callback`. Desktop never forwards `/api`, `/ws` or `/oauth` as frontend assets, and signed requests to `/controller` continue to serve the signed frontend build.
- Each start of the service is a new instance. Desktop follows it through its watch stream, which reconnects every second and reloads the window once the same key answers again.

## Sign in and pair for extensions

Extensions act for a Kiroshi user. A user signs in to Kiroshi with the team's OpenID Connect provider, and their T3 Code window pairs the servers that their plugins run on. Neither touches the stock path: Desktop keeps its own sign-in, its saved environments and their credentials, and the window's stock features never send a Kiroshi session or need a pairing. The service never reads, stores or forwards a stock credential. It receives a pairing link, which works once, for each server that it is connected to.

### Set up sign-in

Register the service with your provider as an OpenID Connect client that uses the authorization code flow, then start it with the issuer and client ID. The service asks for the `openid profile email` scopes, sends an S256 PKCE challenge, a state and a nonce with every sign-in, and checks the ID token's issuer, audience and nonce. It accepts a plain HTTP issuer only on a loopback host, for local testing. Register the callback exactly as the service sends it:

| Service | Callback to register | Client |
| --- | --- | --- |
| Personal, on loopback, such as `http://127.0.0.1:3780` | `http://127.0.0.1:3780/oauth/callback`, the default | A native or public client with PKCE and no secret. The provider must allow an HTTP loopback redirect, as [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.3) describes. |
| Personal, in a container or development container whose port is forwarded to a loopback port on Desktop's computer, such as `--origin http://127.0.0.1:43780 --listen 0.0.0.0:3780` | `http://127.0.0.1:43780/oauth/callback`, the forwarded port | As above. The callback reaches the service only through the forward. |
| Shared, on an HTTPS origin such as `https://kiroshi.lan:8443` | `https://kiroshi.lan:8443/oauth/callback` | A confidential client: put its secret in a file only the service account can read and pass `--oidc-client-secret-file`. |

The service refuses to start with a plain HTTP `--origin` or callback on any host outside loopback, such as `http://192.168.1.20:3780`, because both the extension API (sign-in poll secrets, bearer sessions and the event WebSocket) and the authorization code would cross the network unencrypted: serve HTTPS (directly or behind a TLS-terminating proxy with an `https://` `--origin`), or forward a loopback port to the service and pass that loopback `--origin` (such as `--origin http://127.0.0.1:43780 --listen 0.0.0.0:3780`). A plain HTTP callback on `localhost` is refused too; RFC 8252 asks for a loopback IP literal.

```sh
node packages/service/bin/kiroshi-service.mjs serve --state ~/.kiroshi/service --build <dist> \
  --oidc-issuer https://idp.example.com/realms/team --oidc-client-id kiroshi
```

The `ready` line names the issuer and callback, or `"signIn": "off"`. The service reads the provider's discovery document whenever a sign-in starts, for five seconds at most, and not at startup. A provider that is down therefore costs only sign-in: Desktop still loads the frontend, and a sign-in answers `unavailable` (`identity_provider_unreachable`) until the provider is back.

### Sign in

Sign-in runs in a browser, so the provider's scripts and forms never run in Desktop. `GET /oauth/callback` never creates or delivers a session. The [sign-in design](../../docs/technical-designs/sign-in.yml) describes the exchange, the [decision](../../docs/decisions/return-sign-in-through-a-link.yml) what it protects a person from, and the [accepted risk](../../docs/risks/sign-in-link-is-taken-over.yml) what it does not.

1. A client, `desktop` or `page`, calls `POST /api/auth/sign-in` with `{ "client": … }` and gets `{ attemptId, secret, authorizationUrl, expiresAt }`. It keeps the secret, which is in no address and no log, and sends a browser to `authorizationUrl`.
2. The provider returns the browser to `GET /oauth/callback`. The service accepts the attempt's `state` once, exchanges the code with PKCE, verifies the ID token, and makes two one-time values for the attempt: a random return value, and a code of 8 characters to type. It keeps only their digests, in memory.
3. For `page`, the callback redirects to `/controller/signed-in` with `<attemptId>.<returnValue>` in the fragment, which reaches no server. That page removes the fragment, finishes the sign-in when the attempt is the one its tab started, and goes to the address the person opened. For `desktop`, the callback page names the account, opens a `t3code://pair` link that holds the return value once, and shows a button for the same link and the code. The page's script is at `/oauth/callback.js`, on the callback's own host.
4. The client calls `POST /api/auth/sign-in/<attemptId>` with `{ secret, returnValue }` or `{ secret, typedCode }` and gets `{ status: "signed_in", session, expiresAt, user }` once. With the secret alone it learns how the attempt stands: `pending`, or `failed` with `cancelled`, `provider_refused` or `expired`. An unknown attempt and a wrong secret get the same 401. A wrong value answers `wrong_value` with the tries left, and the fifth ends the attempt.

Both requests carry `Kiroshi-Api-Version: 1.2`. A session for Desktop lasts for `--session-ttl`, and one for the page for 12 hours when that is shorter.

A window that was open while the service was updated from 0.3.2 or earlier sends these requests without a version. It gets `unsupported_version` with a message that asks the person to reload.

#### Limits

An attempt lasts five minutes, and what the callback made for it two, and all of it lives only in memory, so a restart ends the sign-ins in flight. The callback accepts each attempt's state once: a replayed or unknown callback shows **Sign-in link already used** without contacting the provider. Sign-in starts are bounded per direct peer socket address (up to 32 active attempts and 60 starts per minute per peer) and by a global ceiling of 256 active attempts. A start beyond a limit answers HTTP 503 `unavailable` with the reason `too_many_sign_ins` and `Retry-After`. Existing valid sign-ins are never evicted, and unverified forwarding headers (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`) are never trusted. When the service sits behind a reverse proxy or port forwarder such as `tailscale serve` or Docker port publishing, all clients arrive from the proxy's direct peer address and therefore share one peer's quota; enforce per-client rate limits at the proxy when serving multiple users behind it. An issuer and subject are one Kiroshi account, whose `userId` stays the same across sign-ins.

### Routes

Paths are relative to the `apiUrl` of the [configuration asset](#configuration), `/api/`. Each request must name the origin's host and come from Desktop's `t3code://app`, the service's own origin or no `Origin` header at all. `Origin: null`, empty `Origin`, duplicate `Origin` headers and any other page origin are refused on HTTP (including `OPTIONS` preflights) and before WebSocket upgrades. Allowed callers get `Access-Control-Allow-Origin` set to their origin, or explicitly `t3code://app` when `Origin` is absent (which Desktop's window sends), with `Vary: Origin`, never a wildcard `*`. Authorization uses `Authorization: Bearer <Kiroshi session>` only; API responses never set cookies or `Access-Control-Allow-Credentials`. The service also answers a private network preflight from allowed callers. Each route marked *session* otherwise answers 401 `unauthenticated` with the reason `missing`, `invalid`, `expired`, `revoked` or, for a refused page origin, `origin`. The `v1/` routes are the [service contract](../../docs/specifications/service-contract.yml)'s and also need `Kiroshi-Api-Version`; so are sign-in and `people`, which need `1.2`. The others are this service's own and outside the contract.

| Request | Needs | Answer |
| --- | --- | --- |
| `POST auth/sign-in` | | The attempt, as above |
| `POST auth/sign-in/<attemptId>` | the attempt's secret | How the sign-in stands, or the session once |
| `GET auth/session` | session | `{ user: { userId, name, email, issuer, subject, owner }, expiresAt }` |
| `POST auth/sign-out` | session | `{ signedOut: true }`; the session is revoked and every WebSocket it opened closes |
| `GET people` | owner session, API `1.2` | `{ people }`: everyone who has an account, whether each is signed in, and when a session of theirs last made a request, to the minute |
| `POST people/<userId>/sign-out` | owner session, API `1.2` | `{ userId, ended }`: ends every session and thread session of that person and closes their WebSockets, and their running calls and their own background jobs stop as `interrupted` (`access_revoked`). A sign-in of theirs that the provider verified and no client finished ends too. Scheduled jobs keep their schedule, and the person can sign in again until the provider refuses them |
| `GET plugins/<pluginId>/people` | owner session, API `1.3` | How far each person who has an account is with an installed plugin: `finished`, the settings and permissions that are `missing`, and every setting of their own that is `unset`. No value of a setting |
| `POST frontend/activation` | session | The caller's active and suspended plugins, for the T3 Code window. `{ servers }` has the environment IDs of the window's servers, which `GET` takes as `server=<environment ID>` in the query, and `waitingServers` gives those that the caller's plugins wait for, with the plugins and what has to change first (`ended`, `agent_pending`, `agent_disconnected`, `reconciling`, `server_unavailable`, `server_changed`); without a `reason`, it can be paired now |
| `GET pairings` | session | `{ pairings }`: the caller's own, without credentials |
| `POST pairings` | session | `{ link, environmentId }` pairs that server; see below |
| `GET pairings/<environmentId>` | session | The pairing, checked now through its own session: `confirmed`, `unavailable`, `changed` or `ended` |
| `DELETE pairings/<environmentId>` | session | Ends the pairing and answers its recorded session |
| `POST pairings/status`, `POST pairings/end` | session | The same two for `{ environmentId }` in the body. An address holds neither the IDs `.` and `..` nor a very long one |
| `GET configuration` | session | The caller's effective configuration, the settings `schemas` it is validated against (each plugin's manifest schema tightened by the team base's), field provenance, active vs latest base revision timing, personal layers, revision history and any visible conflicts |
| `POST configuration/base` | session, owner | Publishes a new versioned team base layer; non-owners get 403 `denied` (`not_owner`); invalid revisions roll back keeping the last valid revision (422); stale `expectedRevision` gets 409 `revision_conflict` |
| `PUT configuration/personal` | session | Validates and saves the caller's ordered personal layers immediately; invalid updates roll back keeping the caller's last valid personal revision (422); never affects other users |
| `POST configuration/preview` | session | Validates a candidate base (owner-only) or personal layer stack without saving |
| `GET v1/signing-key` | API `1.4`, no credential | The contract's `SigningKey`: the public half of the signing key, for outside services that check [signed calls](../../docs/user/signed-calls.md) |
| `GET v1/sessions` | session, version | The contract's `SessionList`: the stock sessions of ended pairings not yet `marked_revoked`, every one for a service owner, the caller's own otherwise |
| `POST v1/sessions/mark-revoked` | session, version | The contract's `SessionMark`; records a session `marked_revoked` |
| `GET v1/agents` | session, version | The contract's `AgentList`: every Agent for a service owner, or Agents whose servers the caller paired through them |
| `POST v1/changes` | session, version | The contract's `ChangeRequest`: service-owner changes including `agent.approve`, `agent.revoke`, `agent.identity`, `agent.tags`, and `reach.confirm` |
| `GET plugin-sources` | owner session, API `1.3` | The contract's `PluginSourceList`: npm and the GitHub organizations that owners added, with how each token is kept |
| `POST plugin-sources` | owner session, API `1.3` | A `PluginSourceAdd` lists the organization with the token and adds it when that works. `PUT plugin-sources/<organization>` takes a `PluginSourceToken` the same way, and `DELETE` on the same path removes the organization and its token. See [Plugins of a GitHub organization](docs/plugin-installation-and-runtimes.md#plugins-of-a-github-organization) |
| `GET plugins/<pluginId>/connections` | owner session, API `1.3` | The contract's `PluginConnectionList`: what the pinned version declares in `kiroshi.connections`, with the address and how each credential is kept |
| `PUT plugins/<pluginId>/connections/<name>` | owner session, API `1.3` | A `PluginConnectionSet` enters the address and, unless it stays as it is, the credential, and is answered with the `PluginConnection`. The [stored secrets](src/extensions/stored-secrets.mjs) keep the credential. `DELETE` on the same path removes both |
| `GET connections` | session | `{ connections }`: name, address, allowed actions, limits and whether each has credentials and signs its calls, of the connections that every plugin can call. For a service owner also those that a removed plugin left behind, with its `pluginId` |
| `POST connections` | owner session | `{ name, url, allowedActions, bearerToken?, credential?, headers?, signed?, personOnly?, controllerOnly?, onlyPlugin? }` registers or replaces a connection that every plugin can call, or `onlyPlugin` alone. With `signed`, the Controller states in each call who began it and [signs it](../../docs/user/signed-calls.md). `personOnly` and `controllerOnly` refuse the calls that no person began and those that did not run on the Controller all the way. A name that belongs to a plugin's connection is refused. `credential` is the contract's `SecretEntry` and can name a secret in OpenBao, and `bearerToken` is the credential itself. Kiroshi sends either as `Authorization: Bearer`. A secret belongs there: `headers` are settings, which stay in the Controller's private `connections.json`, also with OpenBao. A service that takes its key in another header needs it in `headers` |
| `DELETE connections/<name>` | owner session | Removes a connection that every plugin can call, or one that a removed plugin left behind, and the credential that Kiroshi wrote for it |
| `PATCH agents/<agentId>` | owner session | Renames an Agent's display name |

The Agent protocol WebSocket listens at `/ws/agent` on the Controller's origin and accepts only Ed25519 Agent keys; see [Kiroshi Agents](docs/agents.md).

The event WebSocket at `eventsUrl`, `/ws`, takes the same host and origin checks before it upgrades. Its first message is the contract's `hello` with the session; the answer is `welcome`, or an `error` and a closed socket. Signing out or reaching the session's expiry (including lifetimes up to 30 days) sends an `error` with the reason `revoked` or `expired` and closes the socket. A `thread` subscription needs the caller's own pairing with that server (otherwise `denied`, `no_pairing`) and a confirmed server (otherwise `unavailable`), and then carries the server's thread changes, observed through that pairing alone. If the paired server disconnects, every affected active subscription ends with `interrupted` (`server_lost`) while the WebSocket and unrelated subscriptions stay open, and a fresh resubscription reconfirms the authenticated environment before streaming again. An `availability` subscription is accepted and stays quiet until plugins exist. A `configuration` subscription, on connections that declared API `1.1`, carries the revision numbers of the user's configuration each time they save personal layers, an owner publishes a team base or a plugin's pin changes; Desktop and `/controller` reload `GET configuration` on it.

### Pair a T3 Code server

A T3 Code window does this by itself for each of its servers that waits for a plugin of the signed-in user, as the [service roles](../../docs/technical-designs/service-roles.yml) `connecting-servers` section describes. Its link allows `orchestration:read` and `orchestration:operate`, which is all that Kiroshi uses, and is labelled with the user's name, so that several people can tell their sessions apart at one server. A program does it like this:

1. On the T3 Code server's host, create a pairing link with `t3 auth pairing create --base-url <server URL>`. Any stock pairing link works, and one without `--scope` allows more than Kiroshi uses. It looks like `http://10.0.0.11:3773/pair#token=…`, works once and expires.
2. Read the environment ID you mean to pair from the server, for example with `curl <server URL>/.well-known/t3/environment`.
3. Send both: `POST /api/pairings` with `{ "link": "…", "environmentId": "…" }`.

The service authorizes the pairing destination before any DNS lookup or network activity. A shared Controller fails closed by default and connects only to exact origins listed in `--pairing-origins` (`KIROSHI_PAIRING_ORIGINS`). A personal loopback Controller allows local loopback servers by default, excluding itself (both its external origin and its listening address), plus any private or remote origins listed in `--pairing-origins`. Every outbound HTTP call, renewal, WebSocket upgrade and 401 refusal check uses the same restricted transport: redirects are forbidden, DNS is resolved once inside the socket lookup with no lookup race, and self, invalid or unsafe addresses (unspecified `0.0.0.0/8` and `::`, link-local and cloud metadata `169.254.0.0/16`, `fe80::/10` and `fd00:ec2::254`, multicast, broadcast/reserved, zone-scoped IPv6 and mapped equivalents such as `::ffff:0:0/96`, NAT64 and 6to4) are rejected. Unauthorized destinations answer 403 `denied`. The address of a [connection](../../docs/technical-designs/plugin-settings.yml) needs no place in `--pairing-origins`: the service owner who saves it allows it for the calls of that connection, and every other check above applies to it, on the Controller and on an Agent.

After authorization, the service checks the server's public descriptor first and refuses a link to another environment, `identity_mismatch` naming both IDs, before the token is spent. Then it exchanges the token through [`@wyrd-company/t3code-lib`](https://github.com/wyrd-company/t3code-client) with a new proof key used by this pairing alone, opens an authenticated connection and reads the environment ID from the server configuration it returns. The public descriptor proves nothing, so a server that only claims the environment is caught here: the service ends the new session as below, records it, and refuses the pairing with `identity_mismatch`. A spent or expired link answers `exchange_rejected`, and a server it cannot reach `server_unreachable`. Each user has one pairing per server, `already_paired` otherwise, and a request that arrives while another one pairs the same server waits for it and tries its own link when that fails, and only that user can see, use or end it: another user's request answers `denied`, `no_pairing`. A link reaches the service, so the service must reach the server's address too.

The server lists each pairing as its own client session, labelled **Kiroshi** unless the link had a label, with the proof-bound `dpop-access-token` method, beside the sessions of Desktop and other clients. The service renews the session's access token as it uses it. The `tokenExpiry` it records is that token's; the server's own deadline for the session is later and only the server knows it.

This is the Controller's own pairing, for a server it reaches over its own network. A server that runs an approved Kiroshi Agent is paired through that Agent, which keeps the session beside its server; see [Kiroshi Agents](docs/agents.md) for standalone Agent setup, enrollment, combined mode, recovery, and revocation.

### End a pairing

Removing a pairing, a definitive rejection by the server and a failed identity check all end it in one order: the service stops making requests with the session and stops renewing it, closes every connection it authenticated with it, deletes the token and proof key, and only then records the session `deleted`. If a step fails it records `deletion_unconfirmed`. Signing out ends the Kiroshi session, not the user's pairings.

A pairing that its user removed, or whose session the server's owner revoked, was ended on purpose. T3 Code windows leave that server alone, and `waitingServers` says `ended`, until the user turns on a plugin that is placed there. `ended-sessions.json` keeps that as `turnedOn`.

Kiroshi never ends the session at the server: the stock server lets a session revoke only others, and only the server's owner should do that. The session stays in the server's list, and in `GET v1/sessions`, until its owner revokes it with `t3 auth session revoke <session ID>` and the user or a service owner records that with `POST v1/sessions/mark-revoked`. A proof-bound session is useless without its deleted key in the meantime.

### When something fails

| What happens | Extensions | Stock work |
| --- | --- | --- |
| The provider is down | Sign-in answers `unavailable` (`identity_provider_unreachable`); existing sessions keep working | Unaffected |
| The Kiroshi session expires or the user signs out | Requests answer 401 `expired` or `revoked`, and its WebSockets close | Unaffected |
| A paired server stops or cannot be reached | The pairing stays held and reports `unavailable`; it is `confirmed` again once the same server answers | Unaffected elsewhere |
| A paired server answers with another environment | The pairing reports `changed` and is not used | Unaffected |
| The server's owner revokes the pairing's session, or it expires there | The next check reads the stock `session_revoked` or `session_expired`, ends the pairing and records the session | Unaffected; other clients' sessions stay |
| Any other refusal, a timeout or a closed connection | Treated as `unavailable`, never as a rejection, so the pairing is kept | Unaffected |

### The Controller's page and layered configuration

The page at `/controller` opens on the installed plugins. Service owners add a plugin from the list of published ones, and open a page for each installed one, with where it runs, who uses it, its version and its removal. When a newer version is there, the start page and the plugin's page say so, and `/controller/plugins/<pluginId>/update` installs it. Everything about policies, bindings, Agents, assignments and configuration layers is under **Advanced**, at `/controller/advanced/<section>`. `src/extensions/ui/plugin-pages.js` draws the plugin pages with what `words.js` says of each state, and those pages keep the words policy, binding, pin, layer and revision out. `update-page.js` draws the page for an update, with `notes.js` for the author's notes and `corrections.js` for the team settings that the new version does not accept. `app.js` holds the session, the addresses and the configuration sections, and `policy-ui.js` the other sections under **Advanced**. [scripts/controller-page-check](../../scripts/controller-page-check/README.md) walks the plugin pages in a browser and checks their accessibility.

When sign-in is configured, the Controller serves the page at `/controller` from the Controller's own origin with a strict Content Security Policy (no inline scripts or styles) and bearer session authentication in `sessionStorage` (no cookies). A page without a session [signs in](#sign-in) by itself, in the same tab. After signing out, when a session ends in an open page and when the provider cannot be reached, it shows a **Sign in** button instead. This sign-in is separate from stock T3 Code Desktop connections.

Under **Advanced**, service owners publish versioned team base layers in **Team settings as a file** (kept separate from personal controls); members see a read-only view of the published base and manage only their own ordered layers under **My layers**, or change single settings in Desktop's **Settings → Plugins**. Beside the base layer a revision holds what an owner decides for each plugin: `required`, `locked` and `owner`, the values of its owner settings, which only owners and the plugin's backend read. They apply to everyone from the latest revision, also to a user whose configuration is rolled back. Every declared plugin entry requires an explicit boolean `enabled` field. The Controller applies the active base first and personal layers in order: last declaration wins, omission inherits the previous value, named settings replace as a whole (including lists), and **Why a setting has its value** shows the exact source layer and revision for every field. A published base revision applies to everyone at once, also to users who are signed in, and personal layer changes validate and apply immediately. An invocation that is running keeps the revision it started with. If validation fails — including when a newly published base revision conflicts with a user's existing personal layers — the Controller keeps the last valid revision (rollback) and shows structured conflict details naming the conflicting layer, plugin, setting and interacting base setting. Enabling a plugin in configuration never grants any permission grant and never assigns the plugin to a target. See the [layered configuration contract](../../docs/specifications/layered-configuration.yml) and [synthetic examples](../../docs/examples/layered-configuration/README.md).

### Plugin packages, trust controls, policy bindings and Agent routing

The service exports its package lifecycle manager, host operations and unified authenticated operation dispatcher (`@wyrd-company/kiroshi-service/plugins`) alongside its disposable worker runtime boundary (`@wyrd-company/kiroshi-service/runtime`). Every caller — widgets, independent clients (`POST /api/v1/calls`), background jobs, approved MCP thread sessions and nested `plugin.invoke` delegations — passes through the same authorization order (API version, credential, schema, operation, target resolution, caller enablement/grants/pairing/thread context, placement/compatibility/exposure/readiness, input schema) before any dispatch occurs. Denied operations are never sent to a Kiroshi Agent, and running in combined mode or on an Agent adds no authority.

Host operations enforce declared and user-granted access on every step and recheck live authority before execution, before resuming a worker and before releasing a result. Agents, triggers and shared jobs run without a person, and for them only what the package declares and where an owner placed it counts. `config.read` returns the invoking user's resolved settings for the calling plugin at the invocation's base revision, or the team's settings when no person began the call, with the values of its owner settings for a backend of contract `1.4`, always from the Controller; `state.read` and `state.write` persist a plugin's state for the thread, the team or the person that a backend of contract `1.6` names, and for the person before that, on the Controller; `shared.list`, `shared.read`, `shared.write` and `shared.delete` persist entries that all of a plugin's users share on the Controller, refuse a change made from an outdated revision and record who made each change; `thread.read` and `thread.command` enforce verified thread context without trusting caller-supplied environment or thread IDs and run through the holder of the person's pairing, or without a person through the server's Agent, which has no session of its own yet and answers `unavailable`; `connection.call` enforces owner-configured destinations, allowed actions, the plugin a connection belongs to, limits on who began the call and where it ran, statements of both that the Controller [signs](src/signed-calls.mjs), in-service credentials and caller-safe error sanitization, and reads the credential for that one call; nested `plugin.invoke` preserves the original caller, thread context and shared remaining deadline, permitting an approved MCP tool to delegate to an authorized non-tool operation on the Controller or its thread's own server while rejecting other servers with `target_conflict`. Revoking a grant, trust, pairing or thread session during a pending host action interrupts local and remote workers immediately without unauthorized resume or output.

Policy bindings (`POST /api/v1/changes`, `GET /api/v1/policies`, `GET /api/v1/assignment`, `GET /api/v1/availability`) decide where installed plugins run across the Controller, individual Agents, Agent tags and everywhere a plugin can run. `POST /api/plugins/add` trusts and pins a staged package, places it, turns it on in the team base and approves its required permissions for the owner as one change, `POST /api/plugins/update` replaces an installed version the same way, as [Adding and updating in one request](docs/plugin-installation-and-runtimes.md#adding-and-updating-in-one-request) describes, and `plugin.place` changes where it runs. Trusting a plugin alone activates it nowhere; overlapping bindings activate once per target and list every explaining binding; removing a plugin removes the policy the Controller manages for it, and is refused with `plugin_in_policy` while an owner's own policy includes it; binding changes push hashed tarballs (`package_request` / `package_chunk`) to affected connected Agents and reconcile disconnected Agents before their first dispatch on reconnect. Under **Advanced**, the Controller's page has sections for **Plugin packages** (staging a package from a folder or a registry, trusting it and upgrading), **Policies & Bindings** (including owner exposure confirmation), **Groups of servers** (separating current Controller assignments from stale last-confirmed Agent reports, plus ended-session cleanup) and **Where plugins are assigned**. See the [plugin installation and runtimes guide](docs/plugin-installation-and-runtimes.md), [Kiroshi Agents](docs/agents.md), [MCP tools, Codex session binding and background jobs](docs/mcp-codex-and-jobs.md), the [service contract](../../docs/specifications/service-contract.yml) and the [runtime error reference](docs/runtime-error-reference.md).

### Private state

Sign-in and pairing keep their state in `<state>/controller/`, a folder only the service account can open. Every file in it has mode 600 and is written whole, replacing the old one only once the new one is complete. The service refuses to start when other accounts can read one of its records.

| File | Holds |
| --- | --- |
| `users.json` | Each account's issuer, subject, name, email and when it was last seen |
| `sessions.json` | The SHA-256 digest of each Kiroshi session, its user and its expiry and revocation time; never the session itself. Ended sessions are kept a day so a caller learns why one stopped working. |
| `pairings.json` | Each pairing's user, environment, server address, stock session ID and last known token expiry; no credential |
| `credentials/<pairing>.json` | One pairing's access token and proof key, in a folder with mode 700 |
| `ended-sessions.json` | The stock session of every ended pairing, with its state |
| `configuration.json` | Published team base revisions with their schemas, requirements, locks and owner settings, and each user's isolated personal layer stack and last valid base revision |
| `thread-sessions.json` | SHA-256 digests of approved thread-session credentials with their user, thread context, approved tools and expiry/revocation state |
| `adapters.json` | SHA-256 digests of registered local Codex stdio adapter credentials bound to each user and paired environment |
| `jobs.json` | Controller-owned job instances of the team and of each user, durable occurrence records and as-of assignment/pairing history |
| `triggers.json` | Which triggers started for which new threads in the last hour, so that a restart runs none of them again |
| `plugin-state.json` | What each plugin keeps for a thread, for the team and for each user, accessed through `state.read` and `state.write`, with the revision of each value. What an earlier Kiroshi kept is at revision 1 |
| `plugin-shared-state.json` | Each plugin's entries shared by all its users, with their revisions and the user ID of whoever last changed them, when a person did |
| `connections.json` | Where each external connection goes, its allowed actions and limits or the plugin it belongs to, and how its credential is kept: the credential itself when the Controller has no OpenBao, and otherwise its place there and the version Kiroshi wrote. No answer returns a credential |
| `agents.json` | Enrolled Agents, tags, policies, bindings, confirmed reach, placement history and durable journal/termination reports |
| `plugins/` | Installed plugin manifests, trust records, per-user grants and retained SHA-512 tarballs |

Back the folder up with the rest of the state. A copy holds the pairings' credentials: treat it as you treat the servers' own access. Sign-in attempts and the client secret never reach it.

## Promote and roll back

The state keeps two builds: the active one and the known-good one. Starting with a new `--build` makes it active and keeps the previous active build as known-good. Starting with `--rollback` makes the known-good build active again and keeps the replaced one as known-good. Starting with neither serves the active build. A retained build whose files changed on disk stops the start. `status` shows both:

```sh
node packages/service/bin/kiroshi-service.mjs status --state /var/lib/kiroshi
```

To promote, stop the old process, then start the replacement with the same `--state` and the new `--build`. A start records the new active build only once it listens. A start that fails before then, such as one made while the old process still holds the address, exits with code 3 and leaves the active and known-good builds and their folders as they were, so a later start or `--rollback` serves what it would have served before. Open windows lose the service for the moment no process listens and reload once Desktop accepts the replacement. A window that must load a fresh page during that moment, such as **View → Reload**, shows Desktop's **Custom frontend unavailable** page until the service answers, and returns by itself. **View → Restore Bundled Frontend** always returns a window to Desktop's own frontend.

## Recover a window

**View → Restore Bundled Frontend** always returns a window to Desktop's own frontend, whatever the service does. **View → Use Custom Frontend…** brings it back to Kiroshi.

- **Kiroshi failed to start.** If the connection drops while Desktop loads Kiroshi, Desktop retries when it reconnects. If the startup files still fail to load, choose **Reload** once the connection is stable.
- **The service stopped or is restarting.** The window keeps its page. **View → Reload** shows Desktop's **Custom frontend unavailable** page until the service answers again, and the window returns to Kiroshi by itself.
- **The connection stalled**, for example while a network or VPN reconnects or the service was paused. Desktop stops following the service's watch after 45 seconds without a heartbeat, opens a new one once it can reach the service and reloads the window once. In the stalls the signed check ran, the route, drafts, running turn, pending approval and terminal command were kept; text typed but not yet saved as a draft can be lost. Desktop never closes the watch it stopped following, which would leave one more of the six connections Desktop allows a host in use after every stall, until after five Desktop could no longer load the window. So the service ends a watch through which nothing reached Desktop for more than 30 seconds, once a newer watch from the same address opens after those 30 seconds. If delivery resumes before such a watch opens, one that opens within the next 15 seconds still ends it. A watch that gets its heartbeat every 15 seconds is never ended. The service ends such a watch by resetting its connection, which Desktop handles as it handles a close. A close could wait behind heartbeats a blocked network held back, and keep Desktop's connection in use for up to a minute.
  - **A possible early reload, not seen in a test.** If nothing reached one window for over 30 seconds, for example because its computer slept while the service kept running, and another Desktop from the same address opens a watch, such as another computer behind the same router or proxy, that window can reload once even before Desktop would have given up, or when its computer wakes.
  - **Where only some stalls are caught.** The service tells a stalled connection from a quiet one only on Linux and only when Desktop connects to it directly. On another system, or behind a proxy that answers for Desktop, such as `tailscale serve`, it ends only watches it left without a heartbeat itself. A network device between Desktop and the service that drops the reset would leave Desktop's connection in use until Desktop notices on its own. There, after five network stalls in one Desktop session the window can show **Custom frontend unavailable** while the service is healthy: choose **View → Restore Bundled Frontend** to keep working, and after Desktop next starts choose the service again with **View → Use Custom Frontend…**. These setups were not tested.
- **The service has another key**, because its state was lost or replaced. Desktop never adopts a new identity on its own. The open window keeps its page, **View → Reload** shows the unavailable page after about 30 seconds, and choosing the service again in the same session can fail, because Desktop holds its connections to the service it refused. Quit and start Desktop, which starts on its bundled frontend, then choose the service with **View → Use Custom Frontend…** and approve the new fingerprint once it matches the `fingerprint` the service prints.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Stopped by SIGTERM or SIGINT, or a command finished |
| 2 | Invalid options or configuration, such as an origin Desktop would refuse |
| 3 | A startup check failed, or the service could not listen: the state, key, build, certificate or address. The recorded builds are unchanged. |

## Staging controls

A staging service can be started with `--staging-control 127.0.0.1:<port>`, a loopback listener that holds each start and interval open. `--staging-hold-listen` starts the process, loads its key and build and then waits for `POST /listen`. `POST /watches/end` ends the open watch streams while assets keep answering; `/watches/hold` leaves new watch requests unanswered until `/watches/release`; `/watches/stall` stops heartbeats until `/watches/resume`, on every watch stream or, with `?watch=<id>`, on that one alone. `GET /watches` lists the open watch streams with their ids, the address and port each came from, when it opened and when it last sent a heartbeat. `GET /status` reports the instance, builds, watches and the totals of requests and signed requests since the process started; `GET /requests` lists the latest 5000 requests. Never enable them on a service people use.

## Check it

```sh
node --test packages/service/test/
```

Run `pnpm install --frozen-lockfile` here first. The tests check every response with a client that follows Desktop v0.1.16's own checks, including tampered bytes, another instance, another key, an origin Desktop refuses, HTTPS on a private name, promotion and rollback. The sign-in and pairing tests run the service against a synthetic OpenID Connect provider and synthetic T3 Code servers: PKCE, single-use completion and callbacks, tampered ID tokens, origins and hosts on HTTP and the WebSocket, sign-out and expiry, two users and two servers, wrong and spoofed environments, revoked sessions, restarts and private state.
