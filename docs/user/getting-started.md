---
title: Getting started
product: kiroshi
order: 1
install: true
---

# Start Kiroshi and open it in T3 Code Desktop

![Terminal workflow starting the Kiroshi Controller, checking /healthz, and printing its signing fingerprint](assets/demo.gif)

The recording checks `kiroshi version --json`, starts a loopback Controller on `127.0.0.1:13780`, queries `GET /healthz`, prints the signing fingerprint with `kiroshi fingerprint`, and stops the service cleanly. Regenerate it from the repository root with `vhs docs/user/assets/demo.tape`.

In this tutorial, we install the `@wyrd-company/kiroshi` npm package, start a personal Kiroshi Controller on loopback, and open the signed Kiroshi frontend in unmodified T3 Code Desktop. By the end, Desktop renders Kiroshi while keeping all of your stock T3 Code servers and credentials unchanged.

## Prerequisites

- Node.js `26.15.1` or later.
- T3 Code Desktop matching the upstream release pinned by your installed Kiroshi build (check `kiroshi version --json`).

## 1. Install Kiroshi

Install the package with lifecycle scripts disabled:

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi
```

Verify the installed version, bundled frontend provenance, and license notices:

```sh
kiroshi version --json
```

Confirm that `frontend.bundled` is `true`, `frontend.provenance.releaseInput.tag` matches your Desktop release, and both `notices.license` and `notices.notice` are `true`.

## 2. Start Kiroshi on loopback

Choose a private directory outside `node_modules` for persistent state. Starting without an OpenID Connect issuer serves the signed frontend without sign-in or extensions:

```sh
kiroshi run --role controller \
  --state ~/.kiroshi/service \
  --origin http://127.0.0.1:3780
```

Kiroshi prints JSON lines including `ready` (with the origin, signing fingerprint, and active build) and `listening`. Keep this terminal running.

## 3. Connect T3 Code Desktop

1. Open T3 Code Desktop and choose **View → Use Custom Frontend…** (on Linux and Windows, tap **Alt** to show the menu).
2. Enter `http://127.0.0.1:3780` and choose **Trust and Use**.

Desktop reloads into Kiroshi and remembers the signing key across restarts. You can return to Desktop's bundled frontend at any time through **View → Restore Bundled Frontend**.

## 4. Enable sign-in and a local Agent (combined mode)

To sign in for plugins and run them beside a local T3 Code server on the same machine, first stop the Step 2 Controller process in its terminal with `Ctrl+C` (so port `3780` and the `~/.kiroshi/service` state lock are released cleanly). Then start Kiroshi in combined mode with your OpenID Connect provider and local T3 Code server URL:

```sh
kiroshi run --role combined \
  --state ~/.kiroshi/service \
  --origin http://127.0.0.1:3780 \
  --oidc-issuer https://idp.example.com/realms/team \
  --oidc-client-id kiroshi \
  --owners '["<owner-subject>"]' \
  --agent-server http://127.0.0.1:3773
```

Replace `<owner-subject>` with your OpenID Connect `sub` claim from the configured issuer, and register `http://127.0.0.1:3780/oauth/callback` as a public PKCE redirect URI at your provider.

In a second terminal, confirm the combined-mode Controller is listening and retains your active build:

```sh
curl -fsS http://127.0.0.1:3780/healthz
kiroshi status --state ~/.kiroshi/service
```

Then open `http://127.0.0.1:3780/controller`, which signs you in through your identity provider, and open **Servers** to review and approve the waiting server. [Enroll and manage Kiroshi Agents](manage-agents.md) explains the fingerprint check. When you turn on a plugin that runs on the server, T3 Code [connects it for you](use-plugins.md#plugins-that-run-on-your-t3-code-servers).

Reopen Desktop. [Sign in and set up any required plugins](use-plugins.md#sign-in) to reach T3 Code. **Use the standard T3 Code** switches back to Desktop’s bundled frontend.

## Next steps

- Understand the Controller, Agent, and trust boundaries in [How Kiroshi works](how-kiroshi-works.md).
- Run Kiroshi inside a development container with [Run Kiroshi in a Dev Container](devcontainer.md).
- Share one Controller with a team in [Deploy Kiroshi as a container](deploy-container.md).
- Look up every CLI command and environment variable in [CLI and configuration reference](cli-and-configuration.md).
