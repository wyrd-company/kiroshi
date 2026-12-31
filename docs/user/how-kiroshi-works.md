---
title: How Kiroshi works
product: kiroshi
order: 6
---

# How Kiroshi works

Kiroshi extends unmodified T3 Code Desktop without replacing stock T3 Code servers, stock credentials, or ordinary coding workflows. It splits responsibilities across a derived signed frontend, a Kiroshi Controller, optional Kiroshi Agents, and disposable plugin worker processes.

## Signed custom frontend

Each Kiroshi release derives a base Kiroshi web bundle from one pinned upstream T3 Code release, applying Kiroshi's unofficial-build notices and eight additive UI extension points (`sidebar-widget`, `sidebar-page`, `thread-details-widget`, `right-panel-tab`, `thread-field`, `settings-section`, `composer-button`, and `message-check`). The Kiroshi Controller signs every frontend asset response with a persistent ML-DSA-44 key stored in `<state>/identity/signing-key.pem` and publishes a credential-free `/kiroshi-config.json` asset telling the frontend where `/api/` and `/ws` live.

Desktop verifies the signature, instance ID, status, content type, and exact bytes on every response. When Kiroshi is unavailable or signed out, Desktop remains usable for all stock T3 Code work, and **View → Restore Bundled Frontend** always returns to Desktop's bundled UI.

## Controller, Agents, and combined mode

- **Kiroshi Controller:** serves the signed frontend, hosts the `/controller` configuration web UI, handles OpenID Connect sign-in, stores team and personal configuration layers, manages installed plugin packages and policy bindings, runs `/mcp`, schedules background jobs, and authorizes every operation call.
- **Kiroshi Agent:** runs alongside one T3 Code server, connects outbound to a single Controller over `/ws/agent` using a pinned Ed25519 key pair, holds server pairing credentials privately beside that server, receives hashed plugin tarballs from the Controller without needing registry access, and runs assigned plugin operations on that host. An Agent starts no frontend HTTP server and holds no schedules. T3 Code [connects people to its server](use-plugins.md#plugins-that-run-on-your-t3-code-servers) when a plugin of theirs runs there.
- **Combined mode:** runs one Controller and one local Agent in a single standalone installation (for personal loopback or Dev Container use) while still keeping separate `<state>/controller` and `<state>/agent` stores and enforcing the same enrollment, approval, and authorization checks.

## Separation of trust, configuration, and grants

Kiroshi keeps three independent controls separate so installing or enabling a plugin never silently grants authority:

1. **Owner package trust:** a service owner stages a package statically, inspects its manifest and detected lifecycle scripts (which Kiroshi never runs), and pins a specific `(pluginId, version, integrity, runtime)` release. Adding a plugin does this and runs it in the places the owner chose, after showing what its code can read in each. A package that is only trusted runs nowhere until it is placed or a policy binding assigns it.
2. **Layered configuration:** service owners publish versioned team base layers, which apply to everyone at once, while each user changes their own settings in **Settings → Plugins** in Desktop or manages ordered personal layers in `/controller` (applied immediately). A plugin package declares its settings and their limits, and the team base can only make those limits stricter. Enabling a plugin in configuration grants no permission and assigns no target.
3. **Per-user permission grants:** each user explicitly approves a plugin's declared `required` and `optional` access names. Revoking a grant interrupts the user's in-flight invocations immediately without affecting other users or owner trust. What a thread or the team does without a person, such as a trigger or a shared job, needs nobody's approval: it does what the package declares, where a service owner placed the plugin.

## Whose things are

What a plugin does and keeps belongs to the thread it is about, then to the team, and only then to a person. Everyone who opens a thread sees the same. A trigger runs once for a new thread, however many people use its server, and a shared job is the team's, whichever service owner turned it on. A person owns how their own window looks and what is theirs by nature, such as their name.

## Disposable worker runtimes

Every plugin invocation runs inside a disposable worker process with enforced memory, RSS, payload size, host-operation count, and deadline limits.

- **JavaScript backends** run under the target's operating system account and therefore have ambient access to files and stores readable by that account. Whenever a role change widens ambient reach, Kiroshi holds JavaScript backends on that target until an owner confirms the wider exposure.
- **Standalone WebAssembly backends** require zero imports and one bounded 32-bit linear memory (`memory`), acting strictly through Controller-authorized host operations (`config.read`, `state.read`, `state.write`, `shared.list`, `shared.read`, `shared.write`, `shared.delete`, `thread.read`, `thread.command`, `connection.call`, and nested `plugin.invoke`).
