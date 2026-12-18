# Extension sign-in and pairing check

This folder checks Kiroshi sign-in and pairing for extensions live, the way a user meets them, with synthetic accounts and data only. It runs on one Linux host:

- two unmodified T3 Code servers of the release, from the release input's verified server archive, each with a synthetic Git project, the stock Replay agent from the release's own source so a thread can change without a provider account, and a stock client session that stands in for an existing stock connection such as Desktop's;
- [Dex](https://dexidp.io), an independent OpenID Connect provider, in Docker, with two synthetic users and a public and a confidential client;
- the [Kiroshi service](../../packages/service/README.md) from this checkout, signing in through each kind of callback: on loopback, in a container reached through a port Docker forwards to this host's loopback, and on a shared HTTPS origin (`https://kiroshi.lan`) with a certificate from a synthetic authority;
- Chrome for Testing as the user's system browser, which signs in at Dex's own login form.

## Run

You need Docker, Node.js 26.14.0 or later, `git`, `openssl`, Chrome for Testing, the [verified server download](../../release-inputs/README.md#verify-the-matching-desktop-and-server-downloads) of the release and a Git directory that holds the release tag, such as a clone of the upstream repository. Install the service's dependencies first:

```sh
pnpm --dir packages/service install --frozen-lockfile
node scripts/extension-check/live-check.mjs --input release-inputs/v0.1.16.json \
  --server-archive <downloads>/t3-0.1.16-linux-x64.tar.gz --upstream <t3code clone>/.git \
  --chrome <chrome> --out <new evidence folder> [--port-base 47200] [--prefix <name>] [--chrome-no-sandbox] [--keep]
```

It takes about two minutes. It listens on nine loopback ports from `--port-base` and names its two containers with `--prefix`, so runs with different values do not meet. `--chrome-no-sandbox` starts Chrome without its sandbox where the host cannot provide one, such as inside a container; every page it opens is local and synthetic. `--keep` leaves the containers and the scratch folder for inspection. The check removes both otherwise, also when it fails.

It writes `results.json` and `report.md`, with every check, what it observed and the versions it ran, plus `screenshots/` of the provider's login form, the callback page and the refused replay for each kind of callback, and `logs/` of every process. It ties the run to the checkout's revision and records whether the checkout had uncommitted changes. The run passes only when its last step is reached and every check held; it exits 0 then and 1 otherwise. No log or result holds a session, token or key.

## What it checks

| Area | Checks |
| --- | --- |
| `setup` | The archive is the release input's download, the tag is the input's commit, and the two servers report the release with distinct environments. |
| `loopback`, `forwarded`, `shared` | For each callback (loopback, forwarded loopback, and shared HTTPS `https://kiroshi.lan`): no session means `unauthenticated` (`missing`); the authorization request carries an S256 challenge, state and nonce and names that callback without leaking secrets or confirmation codes; the browser signs in at Dex and lands on the protected confirmation page (`Confirm Kiroshi sign-in`) with account, service and warning to use only your own Desktop's code and cancel unsolicited requests while the poll stays `pending` (no GET session minting); explicit same-origin POST confirmation with the code finishes sign-in so the poll receives the session once; replaying the callback URL is refused; the session works on HTTP from `t3code://app` and absent `Origin` with explicit `t3code://app` CORS (never wildcard) and no cookies; foreign, `null` and empty origins are refused on HTTP and before WebSocket upgrades; the event WebSocket welcomes it. The loopback service refuses another host name, the forwarded one runs behind a published container port, and the shared one answers only HTTPS and fails closed on pairing destinations by default. |
| `pkce` | The service refuses a callback for a state it never issued without spending the code. Dex then refuses that code with another verifier and without one, and accepts a code with its own verifier. |
| `pairing` | A link to another environment than the named one is refused before any exchange. Two users pair separate environments through `@wyrd-company/t3code-lib`, each as its own proof-bound stock session labelled Kiroshi beside the stock client's. The recorded token expiry is earlier than the server's session deadline. Credentials sit in private files the records never repeat, and the store holds no stock client credential. Another account can neither use nor end a pairing. A link another client already used is refused. A server whose public descriptor claims another environment is caught by the authenticated connection; that session is ended, recorded, left on the server for its owner, revoked with the stock command and recorded `marked_revoked` by its user only. |
| `events` | A thread the Replay agent runs on a paired server reaches its user's WebSocket subscription; another user is denied and receives nothing. |
| `failures` | Stopping a paired stock server ends its active thread subscription with `interrupted` (`server_lost`) while the WebSocket, another server's active subscription, other pairing and stock actions continue; resubscribing while down reports `server_unavailable`; once the server returns, the same held session is confirmed again and a fresh resubscription delivers live events. A session the server's owner revokes ends the pairing as a definitive rejection while the stock client keeps working. Removing a pairing deletes its credential, records the session and leaves it at the server. |
| `lifecycle` | Sessions and pairings survive a service restart. Signing out refuses the session on HTTP and closes its WebSocket, while stock actions and the other user's pairing continue. |
| `expiry` | A session past its lifetime is refused on HTTP and its WebSocket closes, while stock actions continue. |
| `stock` | Stock actions with the stock client credentials, an authenticated read, an RPC call and a shell snapshot, work before Kiroshi is involved and at the end. |

## Desktop check

[`desktop-check.mjs`](desktop-check.mjs) shows the same separation in unmodified Desktop, as a user meets it. It reuses the [signed Desktop check](../signed-check/README.md)'s image, container start script and Desktop driver, and needs what that check needs: Node.js 26.14.0 first on `PATH`, whose folder the Desktop container mounts, the image built from the current [Dockerfile](../signed-check/Dockerfile), and a Kiroshi build of the release whose build inputs match this revision. Desktop, the provider and the service share one network namespace, as a personal service on Desktop's computer does.

```sh
pnpm --dir packages/service install --frozen-lockfile
flock -x /workspace/t3code/kiroshi node scripts/extension-check/desktop-check.mjs --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi build> --image <signed-check image> --out <new evidence folder> [--prefix <name>] [--cdp-port 19731] [--keep]
```

Take the workspace's Desktop lock, as above, wherever other Desktop runs share the host. The check takes about ten minutes. It:

1. sets up bundled Desktop as a user leaves it, with a project and a paired remote environment;
2. switches to the Kiroshi frontend from a service with sign-in configured and, without any Kiroshi sign-in, makes stock work in the window: a pending approval, a running turn, an unsent draft and a command running in a terminal;
3. from the window's own origin, `t3code://app`, verifies explicit `t3code://app` CORS on absent `Origin` and strict rejection of `null`, empty and foreign origins, signs in via the explicit same-origin POST confirmation flow, opens the event WebSocket with the session, pairs the remote environment and receives a live paired thread event directly in the window;
4. makes the loopback pairing port unreachable, signs out from the window, signs in again and lets that session expire, checking stock work after each step;
5. switches Desktop to the shared private HTTPS service (`https://kiroshi.lan:8443`) with fingerprint approval, verifies explicit `t3code://app` CORS and stock usability without signing in, completes real shared OIDC + PKCE + code-in-browser POST confirmation (verifying GET callback leaves the poll pending), verifies fail-closed refusal of unconfigured pairing destinations, pairs the explicitly configured private origin, and proves protected HTTP, WSS welcome and a live paired thread event directly in the Desktop window.

After each of steps 2 to 5 it checks the stock work again: the route and draft in the window, the turn and approval in the backend, the background command's output and new input in the terminal, and takes a screenshot. It writes `results.json`, `report.md`, `shots/`, the service's and Dex's logs and `actions.jsonl`. It passes only when it reaches its end and every check held.
