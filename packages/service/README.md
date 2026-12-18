# Kiroshi service

The Kiroshi service serves a [base Kiroshi](../../derivation/README.md) build to unmodified T3 Code Desktop as signed assets, the way Desktop's [custom frontend option](https://github.com/pingdotgg/t3code/blob/v0.1.16/docs/user/custom-frontends.md) expects from a development server. It keeps one signing key in its state, so Desktop keeps trusting it across restarts, and it serves a configuration asset that tells the frontend where the service is, without any credential.

Ordinary T3 Code work never depends on the service beyond these assets: Desktop keeps its own bridge, servers, sign-in and connections. The [frontend transitions](../../docs/technical-designs/frontend-transitions.yml) design describes what an open window does when the service stops, restarts, is promoted or rolled back.

You need Node.js 26.14.0 or later. The service has no dependencies.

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

Each option has an environment variable; an option wins over its variable.

| Option | Variable | Meaning |
| --- | --- | --- |
| `--state` | `KIROSHI_STATE` | The folder for the signing key and retained builds. Required. The service restricts it to its own account. |
| `--build` | `KIROSHI_BUILD` | A build folder with `index.html` at its root. The service copies it into its state and serves the copy. Omit it to serve the active build again. |
| `--rollback` | | Serve the known-good build instead, as described below. |
| `--origin` | `KIROSHI_ORIGIN` | The origin Desktop enters, with any forwarded port. Default `http://127.0.0.1:3780`. |
| `--listen` | `KIROSHI_LISTEN` | `host:port` to listen on. Default: the origin's host and port. |
| `--tls-cert`, `--tls-key` | `KIROSHI_TLS_CERT`, `KIROSHI_TLS_KEY` | PEM files for HTTPS. |
| `--plugin-bundles` | `KIROSHI_PLUGIN_BUNDLES` | A folder of approved plugin browser bundles, served signed below `/plugins/`. |

No option carries a secret. The private signing key stays in `<state>/identity/signing-key.pem`, readable only by the service account; the service refuses to start if other accounts can read it. Back up the state folder: a lost key is a new identity, which every Desktop must approve again; [Recover a window](#recover-a-window) says how.

The frontend reads `/kiroshi-config.json`, signed like every asset:

```json
{ "kind": "kiroshi-service-configuration", "version": 1, "origin": "https://kiroshi.lan:8443",
  "apiUrl": "https://kiroshi.lan:8443/api/", "eventsUrl": "wss://kiroshi.lan:8443/ws" }
```

It names where the frontend reaches the service and nothing else. `apiUrl` and `eventsUrl` are the options of the same names that the [Kiroshi client](../service-client/README.md) takes: the base the [service contract](../../docs/specifications/service-contract.yml)'s request paths are relative to, and the event WebSocket. Desktop never forwards `/api`, `/ws` or the other [backend paths](https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/shared/src/devProxy.ts#L2) as frontend assets, and the service answers them with an unsigned 404 there, as the stock development server does.

## What the service accepts and refuses

- A request with Desktop's challenge header gets a response signed with the service's key and the process's instance id. Desktop checks both, the status, the content type and the exact bytes, and refuses anything else, so a changed byte in transit reaches no window.
- Every request must name the origin's host. A page origin other than Desktop's `t3code://app` or the service's own gets 403.
- Without the challenge header, the service answers only `GET /healthz`, from any address, with its status, fingerprint and builds.
- Each start of the service is a new instance. Desktop follows it through its watch stream, which reconnects every second and reloads the window once the same key answers again.

## Promote and roll back

The state keeps two builds: the active one and the known-good one. Starting with a new `--build` makes it active and keeps the previous active build as known-good. Starting with `--rollback` makes the known-good build active again and keeps the replaced one as known-good. Starting with neither serves the active build. A retained build whose files changed on disk stops the start. `status` shows both:

```sh
node packages/service/bin/kiroshi-service.mjs status --state /var/lib/kiroshi
```

To promote, stop the old process, then start the replacement with the same `--state` and the new `--build`. A start records the new active build only once it listens. A start that fails before then, such as one made while the old process still holds the address, exits with code 3 and leaves the active and known-good builds and their folders as they were, so a later start or `--rollback` serves what it would have served before. Open windows lose the service for the moment no process listens and reload once Desktop accepts the replacement. A window that must load a fresh page during that moment, such as **View → Reload**, shows Desktop's **Custom frontend unavailable** page until the service answers, and returns by itself. **View → Restore Bundled Frontend** always returns a window to Desktop's own frontend.

## Recover a window

**View → Restore Bundled Frontend** always returns a window to Desktop's own frontend, whatever the service does. **View → Use Custom Frontend…** brings it back to Kiroshi.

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

The release routine's transition check runs a staging service with `--staging-control 127.0.0.1:<port>`, a loopback listener that holds each start and interval open. `--hold-listen` starts the process, loads its key and build and then waits for `POST /listen`. `POST /watches/end` ends the open watch streams while assets keep answering; `/watches/hold` leaves new watch requests unanswered until `/watches/release`; `/watches/stall` stops heartbeats until `/watches/resume`, on every watch stream or, with `?watch=<id>`, on that one alone. `GET /watches` lists the open watch streams with their ids, the address and port each came from, when it opened and when it last sent a heartbeat. `GET /status` reports the instance, builds, watches and the totals of requests and signed requests since the process started; `GET /requests` lists the latest 5000 requests. Never enable them on a service people use.

## Check it

```sh
node --test packages/service/test/
```

The tests check every response with a client that follows Desktop v0.1.16's own checks, including tampered bytes, another instance, another key, an origin Desktop refuses, HTTPS on a private name, promotion and rollback. The [signed Desktop check](../../scripts/signed-check/README.md) runs the service with unmodified Desktop.
