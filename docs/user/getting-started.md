---
title: Get started
product: kiroshi
order: 1
install: true
---

# Get started

In this tutorial, we install Kiroshi on one computer, open it in T3 Code Desktop, and sign in to use plugins. Your servers, threads and accounts in T3 Code stay as they are.

You need Node.js `26.15.1` or later and T3 Code Desktop. For plugins you also need an identity provider that speaks OpenID Connect.

## 1. Install Kiroshi

```sh
npm install --global --omit=dev --ignore-scripts @wyrd-company/kiroshi
```

Each Kiroshi release fits one release of T3 Code Desktop. We check which one:

```sh
kiroshi version --json
```

`frontend.provenance.releaseInput.tag` in the answer has to be the version of your Desktop.

## 2. Start it

We choose a private folder for what Kiroshi keeps, and start it on this computer:

```sh
kiroshi run --role controller \
  --state ~/.kiroshi/service \
  --origin http://127.0.0.1:3780
```

Kiroshi prints a line with `ready` and one with `listening`. We leave the terminal open.

## 3. Open it in Desktop

1. In T3 Code Desktop, choose **View → Use Custom Frontend…**. On Linux and Windows, **Alt** shows the menu.
2. Enter `http://127.0.0.1:3780` and choose **Trust and Use**.

Desktop reloads, and the sidebar says Kiroshi. It still has your servers and threads. **View → Restore Bundled Frontend** goes back at any time.

## 4. Turn on plugins

Plugins need to know who you are, so we connect an identity provider. There we register a public client that uses PKCE, with the redirect address `http://127.0.0.1:3780/oauth/callback`. Then we stop Kiroshi with `Ctrl+C` and start it with sign-in, and with an Agent for the T3 Code server on this computer:

```sh
kiroshi run --role combined \
  --state ~/.kiroshi/service \
  --origin http://127.0.0.1:3780 \
  --oidc-issuer https://idp.example.com/realms/team \
  --oidc-client-id kiroshi \
  --owners '["<owner-subject>"]' \
  --agent-server http://127.0.0.1:3773
```

Replace the issuer with your provider's, and `<owner-subject>` with your own `sub` claim there. This makes you the service owner.

1. Open `http://127.0.0.1:3780/controller`. Your provider signs you in.
2. Choose **Servers**. Your server asks to join. Compare its fingerprint with the one after `agent-enrolled` in the terminal, choose **Approve** and then **Approve server**.

   ![A server that asks to join, with the fingerprint to compare](assets/controller-servers.png)

3. Open Desktop again and choose **Sign in**.

   ![Kiroshi's sign-in screen in Desktop](assets/kiroshi-sign-in.png)

T3 Code opens, and **Settings** has **Plugins** now.

## What comes next

- [Add a plugin](manage-plugins-and-policies.md#add-a-plugin) for yourself or your team, and see [how to use it](use-plugins.md).
- [Write your first plugin](first-plugin.md).
- [Share one Kiroshi with a team](deploy-container.md), or [run it in a Dev Container](devcontainer.md).
- [How Kiroshi works](how-kiroshi-works.md) explains its parts.
