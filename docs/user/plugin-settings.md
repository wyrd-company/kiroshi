---
title: Add settings to a plugin
product: kiroshi
order: 11
---

# Add settings to a plugin

A plugin declares its settings in `package.json`, and Kiroshi renders them in **Settings → Plugins** in Desktop, applies team defaults, validates every value and hands the result to the backend. A plugin that has to discover its choices, such as the Git identities on a user's machines, can add its own panel below them.

This page builds one small package, `@example/identity`, that does all three. It assumes you can [author a plugin](author-plugins.md).

## 1. Declare the settings

Add `configuration` to the `kiroshi` manifest. The backend below reads the settings, so the package also asks for the `config.read` permission and declares `backendContract` `1.1`:

```json
{
  "name": "@example/identity",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.identity",
    "hostApi": "^1.0.0",
    "access": { "required": ["config.read"] },
    "configuration": {
      "title": "Git identity",
      "description": "Chooses who your agents commit as.",
      "settings": {
        "defaultIdentity": {
          "type": "string",
          "title": "Default identity",
          "description": "Used when no folder rule matches.",
          "maxLength": 200
        },
        "signCommits": { "type": "boolean", "title": "Sign commits" },
        "cacheMinutes": { "type": "integer", "title": "Cache time", "minimum": 1, "maximum": 120 },
        "cacheLimit": { "type": "integer", "title": "Longest cache time" }
      },
      "constraints": [
        {
          "kind": "lte",
          "setting": "cacheMinutes",
          "limitSetting": "cacheLimit",
          "message": "Cache time cannot be longer than the longest cache time."
        }
      ]
    },
    "frontend": { "module": "frontend.mjs" },
    "backend": {
      "runtime": "javascript",
      "module": "backend.mjs",
      "backendContract": "1.1",
      "operations": [
        {
          "name": "example.identity/v1/discover",
          "input": { "type": "object" },
          "result": { "type": "object", "required": ["identities"] },
          "access": ["config.read"],
          "thread": "none"
        }
      ]
    }
  }
}
```

A plugin with no `frontend` gets the same settings card. The settings stay editable while the plugin is off, lacks a permission or has no target online.

### Setting types

| `type` | Limits it can declare | Control |
| --- | --- | --- |
| `boolean` | | Switch |
| `string` | `minLength`, `maxLength` | Text field |
| `number`, `integer` | `minimum`, `maximum` | Number field |
| `array` of `string`, `number` or `integer` | `minItems`, `maxItems` | List with add and remove |
| `array` whose `items` declare `enum` | `minItems`, `maxItems` | List with a menu of those values to add. It keeps their order and can repeat one |
| any other `array`, and `object` | `minItems`, `maxItems` for an array | JSON editor |

- Any type can declare `enum`, which renders a menu of those values.
- `items` declares an array's item `type` and optional `enum`.
- `title` (at most 100 characters) labels the control, and `description` (at most 300) explains it. Without a title, the setting's key is the label.
- A setting key starts with a letter and continues with letters, digits, `.`, `_` or `-`, at most 64 characters.
- There is no default value in the schema. A setting no one has set is absent, so choose your fallback in code or ask the service owner to set it in the team base.

### Rules across settings

Each entry in `constraints` compares two settings after the layers combine, and applies only when both have a value. Give each a `message` that tells the user what to do.

| `kind` | Refuses |
| --- | --- |
| `in_list` | `setting` when its value is not in the array `listSetting` |
| `lte` | `setting` when it is greater than `limitSetting` |
| `forbid_when` | `setting` equal to `forbiddenValue` while `whenSetting` equals `equals` |

Staging refuses a manifest whose schema has an unknown member, limits no value can meet, or an `enum` value of another type. The [plugin package and configuration schemas](contracts-and-schemas.md) define every member.

## 2. Read the settings in the backend

`config.read` takes an empty object and returns the invoking user's settings for your plugin alone. It works the same on the Controller and on an Agent:

```js
// backend.mjs
const LOCAL_IDENTITIES = ["Ana <ana@example.com>", "Ana <ana@work.example.com>"];

export function invoke() {
  return [1, { operation: "config.read", input: {} }];
}

export function resume(outcome) {
  if (outcome.error) return [2, { code: "example.identity/settings-unavailable", message: "Your settings could not be read." }];
  const { settings } = outcome.result;
  return [0, { identities: LOCAL_IDENTITIES, selected: settings.defaultIdentity ?? LOCAL_IDENTITIES[0] }];
}
```

The result is `{ baseRevision, personalRevision, settings }`. `settings` holds only values that some layer sets, after validation. Read it in each invocation instead of keeping a copy in plugin state, because a user can change a setting at any time.

A Controller or Agent that speaks only backend contract `1.0` cannot run the package. The Controller reports the plugin as incompatible on such an Agent until you update it.

## 3. Add your own panel (optional)

Contribute a `settings-section` from the frontend bundle, which needs `contractVersion` `1.1`. This one asks each online Agent which identities it has, and saves the choice as the `defaultIdentity` setting:

```js
// frontend.mjs
export default {
  pluginId: "example.identity",
  contractVersion: "1.1",
  contributions: [
    {
      point: "settings-section",
      id: "discovered",
      title: "Identities on your machines",
      mount({ element, scope, host, signal }) {
        const list = element.ownerDocument.createElement("div");
        element.append(list);

        async function choose(identity) {
          const result = await host.updateSettings({ defaultIdentity: identity });
          if (!result.ok) list.append(` ${result.message}`);
        }

        let latest = 0;
        async function render({ settings, targets }) {
          const current = (latest += 1);
          const isStale = () => signal.aborted || current !== latest;
          const buttons = [];
          try {
            for (const { target, status } of targets) {
              if (target.kind !== "agent" || status !== "active") continue;
              const { result } = await host.callOperation("example.identity/v1/discover", {
                target: { kind: "server", environmentId: target.environmentId },
                input: {},
                signal,
              });
              if (isStale()) return;
              for (const identity of result.identities) {
                const button = list.ownerDocument.createElement("button");
                button.textContent = identity;
                button.setAttribute("aria-pressed", String(identity === settings.effective.defaultIdentity));
                button.addEventListener("click", () => void choose(identity), { signal });
                buttons.push(button);
              }
            }
            list.replaceChildren(...buttons);
          } catch (error) {
            if (!isStale()) host.reportError(error.message);
          }
        }

        const show = (next) => void render(next);
        show(scope);
        return { update: show };
      },
    },
  ],
};
```

A new scope can arrive while the panel still waits for an earlier discovery, and the answers can come back in any order. `isStale` drops every answer and error except the latest one's, so the panel never mixes two choices.

### What the panel receives

`scope` arrives at `mount` and again at `update` whenever the plugin's settings, conflicts or targets change, including from another window:

| Member | Holds |
| --- | --- |
| `pluginId` | Your plugin's ID |
| `settings.effective` | The resolved values, by setting key |
| `settings.provenance` | The layer that supplied `enabled` and each value: `layerId`, `layerName`, `layerKind` (`base` or `personal`) and `revision` |
| `settings.conflicts` | Why some of the user's saved values are not in use |
| `settings.revisions` | `baseRevision` and `personalRevision` |
| `targets` | Each target the plugin is assigned to and the user can call, with optional `target.label` on Agents (from the Agent name or paired server label), `status` (`active` or `inactive`) and a `reason` when inactive |

### Claim keys your panel renders itself

Add `manages: ["defaultIdentity"]` to a `settings-section` declaration to tell Kiroshi that your panel renders those setting keys. While your `settings-section` is mounted, Kiroshi hides its generic controls (such as raw JSON editors for structured objects or duplicate text fields) for those keys, while keeping schema validation, layering, provenance and resets intact. Whenever the section is suspended, failed or unmounted, Kiroshi automatically falls back to the generic controls so the user can still edit or repair those settings.

### Read settings and open Settings from other widgets

Non-`settings-section` contributions (`sidebar-widget`, `sidebar-page`, `thread-details-widget`, `right-panel-tab`, and `thread-field`) can read your plugin's own effective settings with `host.getSettings()` and subscribe to live updates with `host.onSettingsChange(listener)`. Any view contribution can also jump directly to its card in **Settings → Plugins** by calling `host.openSettings()`.

### Save from the panel

- `host.updateSettings(patch, { reset })` saves every value in `patch`, and removes the user's own value for each key in `reset`, in one step.
- `host.resetSetting(key)` returns one setting to the team default.

Both resolve to `{ ok: true, settings }` or `{ ok: false, code, message, conflicts? }`, and never reject. Calls run in the order you make them. A failed call changes nothing:

| `code` | What happened |
| --- | --- |
| `validation_failed` | A value breaks the schema, a rule or the team's limits. `conflicts` says which |
| `revision_conflict` | Another window saved first. The latest settings arrive through `update`; apply the change again if it still makes sense |
| `unauthenticated` | The user's session ended |
| `service_unreachable` | The Kiroshi service did not answer |
| `request_failed` | The service refused the request |
| `disposed` | The panel was no longer mounted |

Save user choices this way and not with `state.write`. Settings saved here follow the team's defaults and limits, show where they came from, and can be reset.

The panel shows only while the plugin is on, has its required permissions and has a target that can run it. Kiroshi shows the reason in its place otherwise.

## 4. Change the schema in a later version

- Adding a setting, or loosening a limit, affects no one.
- Tightening a limit, removing an `enum` value or adding a rule can refuse values that users saved. For each such user, Kiroshi goes back to their last valid settings, uses the team base's entry, or turns off your plugin alone. It asks them to repair the value in **Settings → Plugins**, and your backend never receives the refused one.
- Changing a setting's `type` makes a new setting of an old name. Prefer a new key.
- The Controller refuses to pin a version whose schema contradicts the team base's schema, or a value the team base sets, and keeps the working version.

## Check it

1. Stage and trust the package on a development Controller, then bind it to an online Agent that supports backend contract `1.1`, as [Manage plugins, policies, and layered configuration](manage-plugins-and-policies.md) describes. The panel asks Agents only, so bound to the Controller alone it stays empty.
2. Pair your account with that Agent's T3 Code server: send the server's pairing `link` and its `environmentId` to `POST /api/pairings`. [Enroll and manage Kiroshi Agents](manage-agents.md) covers enrolling and checking the Agent.
3. Open **Settings → Plugins** in Desktop, turn the plugin on and approve its permission. The panel lists the identities.
4. Change a setting and choose an identity. Both show your personal layer as their source, and `GET /api/configuration` lists them under `effective`.
