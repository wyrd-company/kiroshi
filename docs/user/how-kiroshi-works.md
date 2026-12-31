---
title: How Kiroshi works
product: kiroshi
order: 6
---

# How Kiroshi works

Kiroshi extends unmodified T3 Code Desktop without replacing stock T3 Code servers, stock credentials, or ordinary coding workflows. It splits responsibilities across a derived signed frontend, a Kiroshi Controller, optional Kiroshi Agents, and disposable plugin worker processes.

## Signed custom frontend

Each Kiroshi release derives a base Kiroshi web bundle from one pinned upstream T3 Code release, applying Kiroshi's unofficial-build notices and [extension points for plugins](author-plugins.md). The Kiroshi Controller signs every frontend asset response with a persistent ML-DSA-44 key stored in `<state>/identity/signing-key.pem` and publishes a credential-free `/kiroshi-config.json` asset telling the frontend where `/api/` and `/ws` live.

Desktop verifies the signature, instance ID, status, content type, and exact bytes on every response. When the Controller has an identity provider, [sign-in and required setup](use-plugins.md#sign-in) cover the window until you finish. A turn and terminal keep running underneath. Choose **Use the standard T3 Code** on either screen or **View → Restore Bundled Frontend** in Desktop to work without Kiroshi.

## Controller, Agents, and combined mode

- **Kiroshi Controller:** serves the signed frontend, hosts the `/controller` configuration web UI, handles OpenID Connect sign-in, stores team and personal configuration layers, manages installed plugin packages and policy bindings, schedules background jobs, and authorizes every operation call.
- **Kiroshi Agent:** runs alongside one T3 Code server, connects outbound to a single Controller over `/ws/agent` using a pinned Ed25519 key pair, holds server pairing credentials privately beside that server, receives hashed plugin tarballs from the Controller without needing registry access, runs assigned plugin operations and offers [tools to coding agents](agent-tools.md). An Agent starts no frontend HTTP server and holds no schedules. T3 Code [connects people to its server](use-plugins.md#plugins-that-run-on-your-t3-code-servers) when a plugin of theirs runs there.
- **Combined mode:** runs one Controller and one local Agent in a single standalone installation (for personal loopback or Dev Container use) while still keeping separate `<state>/controller` and `<state>/agent` stores and enforcing the same enrollment, approval, and authorization checks.

## Who decides what a plugin does

A service owner reads what a plugin declares and where its code will run before adding it. Adding or updating a version accepts its declared uses for everyone who uses it. Kiroshi checks each host operation against the package, including calls from jobs, triggers and other plugins. A package that is only trusted runs nowhere until it is placed or a policy assigns it.

An owner chooses **Required**, **On by default** or **Optional**. People can turn off any plugin except a required one. A team base can narrow the package’s setting limits. Each person changes their own settings in **Settings → Plugins**.

## Whose things are

What a plugin does and keeps belongs to the thread it is about, then to the team, and only then to a person. Everyone who opens a thread sees the same. A trigger runs once for a new thread, however many people use its server, and a shared job is the team's, whichever service owner turned it on. A person owns how their own window looks and what is theirs by nature, such as their name.

## Disposable worker runtimes

Every plugin invocation runs inside a disposable worker process with enforced memory, RSS, payload size, host-operation count, and deadline limits.

- **JavaScript backends** run under the target's operating system account and therefore have ambient access to files and stores readable by that account. Whenever a role change widens ambient reach, Kiroshi holds JavaScript backends on that target until an owner confirms the wider exposure.
- **Standalone WebAssembly backends** require zero imports and one bounded 32-bit linear memory (`memory`), acting strictly through Controller-authorized host operations (`config.read`, `account.read`, `state.read`, `state.write`, `shared.list`, `shared.read`, `shared.write`, `shared.delete`, `thread.read`, `thread.command`, `connection.call`, and nested `plugin.invoke`).
