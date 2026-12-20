# Frontend plugin authoring guide

This guide explains how to author, package, register, and wire a Kiroshi frontend plugin across all five Desktop UI extension points using the [frontend extension contract](../../docs/specifications/frontend-extensions.yml) and live Kiroshi service operations.

## Package manifest

Declare your browser entry point under `kiroshi.frontend.module` in `package.json`, alongside your optional `kiroshi.backend` (JavaScript or standalone WebAssembly) and requested `kiroshi.access`:

```json
{
  "name": "@example/notes",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.notes",
    "hostApi": "^1.0.0",
    "access": {
      "required": ["state.read"],
      "optional": ["state.write"]
    },
    "frontend": {
      "module": "frontend.mjs"
    },
    "backend": {
      "runtime": "javascript",
      "module": "backend.mjs",
      "backendContract": "1.0",
      "operations": [
        {
          "name": "example.notes/v1/work",
          "input": { "type": "object", "required": ["key"], "properties": { "key": { "type": "string" } } },
          "result": { "type": "object", "required": ["value"], "properties": { "value": { "type": "string" } } },
          "access": ["state.read"],
          "thread": "none"
        }
      ]
    }
  }
}
```

A browser bundle must be a self-contained ES module whose default export satisfies `FrontendPluginDefinition`. Import only types (`import type { FrontendPluginDefinition } from "@wyrd-company/kiroshi-frontend-extensions";`) so the emitted JavaScript has zero runtime imports of upstream T3 Code modules, Node built-ins, or credentials.

## When a bundle loads

Installing a package activates nothing by itself. The Kiroshi Controller serves a plugin's verified, SHA-512-pinned browser bundle and activates its contributions for a signed-in user only when all of the following hold:

- The service owner has trusted and pinned the package version and startup validation passed.
- At least one policy binding assigns the plugin to a target the user can use (the Controller, or a ready Kiroshi Agent whose server the user has paired).
- The plugin is enabled in the user's effective configuration layers (`enabled: true`).
- The user has approved the plugin's required permission grants (`kiroshi.access.required`).

When a user is signed out of Kiroshi, zero plugin bundles are fetched or registered and stock Desktop remains completely usable.

## Declaring the five extension points

Every contribution declares a unique `id` within the plugin, a human-readable `title`, an optional integer `order` (`-1000` to `1000`, default `0`), and its lifecycle function (`mount` for views or `observe` for thread fields):

| Point | Placement | Scope / context | Instance lifetime |
| --- | --- | --- | --- |
| `sidebar-widget` | Stacked in the Kiroshi sidebar region after stock navigation | `activeThread`, `activeProject` | One per sidebar; updated when active thread or project changes |
| `sidebar-page` | Navigation entry opening `/kiroshi/<pluginId>/<pageId>` in the main area | `location` (`path`, `search`) | One per page visit; updated when route path or search changes |
| `thread-details-widget` | Block inside the stock thread details card | `thread`, `project`, `isServerThread` | One per card; updated when the active thread changes |
| `right-panel-tab` | Tab in the stock right panel beside the conversation | `thread`, `project`, `isServerThread`, `visible` | One per open tab and thread; disposed when switching threads |
| `thread-field` | Value per listed thread row for display, grouping, and filtering | `threads`, `sink`, `signal`, operation hooks | One per field while the sidebar lists threads |

## Calling live operations and targeting

View contributions receive `host.callOperation`, `host.activeTargets`, and `host.onActiveTargetsChange` on `MountContext.host`. Thread fields receive the same optional functions directly on `FieldContext`. The host runtime attaches the user's Kiroshi bearer session, sends `Kiroshi-Api-Version: 1.0`, and automatically cancels in-flight calls and unsubscribes target listeners when the contribution is disposed, fails, or is suspended.

```ts
import type { FrontendPluginDefinition, OperationTarget } from "@wyrd-company/kiroshi-frontend-extensions";

function targetForThread(environmentId: string, activeTargets: () => readonly { kind: string; environmentId?: string }[]): OperationTarget | null {
  const agent = activeTargets().find((entry) => entry.kind === "agent" && entry.environmentId === environmentId);
  return agent ? { kind: "server", environmentId } : null;
}

export default {
  pluginId: "example.probe",
  contractVersion: "1.0",
  contributions: [
    {
      point: "thread-details-widget",
      id: "probe-details",
      title: "Server probe",
      async mount({ element, scope, signal, host }) {
        const render = async (thread: { environmentId: string; threadId: string }) => {
          const target = host.activeTargets ? targetForThread(thread.environmentId, host.activeTargets) : null;
          if (!target) {
            element.textContent = "This plugin is not active on the thread's server.";
            return;
          }
          try {
            const reply = await host.callOperation!<{ text: string }>("example.probe/v1/echo", {
              target,
              input: { mode: "direct", text: thread.threadId },
              thread,
              signal,
            });
            element.textContent = reply.result.text;
          } catch (error) {
            element.textContent = error instanceof Error ? error.message : "Operation unavailable.";
          }
        };

        await render(scope.thread);
        host.onActiveTargetsChange?.(() => {
          void render(scope.thread);
        });
        return {
          update(next) {
            void render(next.thread);
          },
        };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
```

For Controller-bound plugins, pass `target: { kind: "controller" }`. For Agent-bound plugins (such as standalone WebAssembly backends requiring `server-host`), read `activeTargets()` or use the active thread's `environmentId` with `target: { kind: "server", environmentId }`. Whether a backend runs in JavaScript or standalone WebAssembly, frontend contributions call its published operation name identically.

## Lifecycle, hiding, failures, and cleanup

- Always honor `signal` (`AbortSignal`) in asynchronous work and event listeners, and return a `dispose()` handler for any timers or subscriptions you create. Never attach global listeners to `window` or `document`, so stock Desktop keyboard shortcuts continue working.
- Handle operation errors (`denied`, `unavailable`, `interrupted`, `timeout`, `backend_failed`) in place or call `host.reportError(message)` (or `sink.fail(message)` for thread fields) so the host displays an accessible failure notice with a **Retry** control while keeping neighboring contributions and stock controls usable.
- Hiding a widget in the Desktop UI unmounts only that widget contribution; the plugin stays enabled and its authorized operations remain available to other contributions and callers.
- Disabling a plugin in personal settings, revoking a required grant, removing the last policy binding, revoking package trust, or signing out removes stale contributions immediately and suspends dependent views, tabs, pages, and fields in place with a clear reason (`plugin-disabled`, `grant-revoked`, `server-unreachable`, `signed-out`, or `not-installed`).

## Testing locally

1. Validate your declaration and contract types against [`@wyrd-company/kiroshi-frontend-extensions`](README.md) with `pnpm --dir packages/frontend-extensions run check`.
2. Stage, trust, pin, and bind your local package directory in the Kiroshi Controller (`POST /api/plugins/stage`, `POST /api/plugins/trust`, `POST /api/v1/changes`), enable it in your personal configuration, approve required grants, and verify live activation and multi-user isolation with `node --test packages/service/test/frontend-activation.test.mjs`.
