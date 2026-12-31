---
title: Add settings to a plugin
product: kiroshi
order: 14
---

# Add settings to a plugin

Declare your plugin's settings in `package.json`. Kiroshi draws them in **Settings → Plugins** and on the Controller, lets a service owner set values for the team, checks every value and gives the result to your code. You need no page of your own.

This page builds `@example/releases`, which has a few settings, a backend that reads them, and a small panel for a choice that only the plugin can know. It assumes that you have written [your first plugin](first-plugin.md).

## 1. Declare the settings

```json
{
  "name": "@example/releases",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.releases",
    "hostApi": "^1.0.0",
    "places": ["controller", "server"],
    "uses": ["config.read"],
    "configuration": {
      "title": "Releases",
      "description": "Shows which release the work of a thread goes out with.",
      "settings": {
        "calendar": {
          "type": "string",
          "title": "Calendar",
          "description": "The calendar that has your releases.",
          "maxLength": 200
        },
        "showDrafts": { "type": "boolean", "title": "Show releases without a date" },
        "remindDays": { "type": "integer", "title": "Remind before a release", "description": "In days.", "minimum": 1, "maximum": 30 },
        "remindLimit": { "type": "integer", "title": "Earliest reminder", "description": "In days." }
      },
      "constraints": [
        {
          "kind": "lte",
          "setting": "remindDays",
          "limitSetting": "remindLimit",
          "message": "A reminder cannot come earlier than the earliest one."
        }
      ]
    },
    "frontend": { "module": "frontend.mjs" },
    "backend": {
      "runtime": "javascript",
      "module": "backend.mjs",
      "backendContract": "1.6",
      "operations": [
        {
          "name": "example.releases/v1/calendars",
          "input": { "type": "object" },
          "result": { "type": "object", "required": ["calendars"] },
          "access": ["config.read"],
          "thread": "none"
        }
      ]
    }
  }
}
```

### Setting types

| `type` | Limits it can declare | Control |
| --- | --- | --- |
| `boolean` | | Switch |
| `string` | `minLength`, `maxLength` | Text field |
| `number`, `integer` | `minimum`, `maximum` | Number field |
| `array` of `string`, `number` or `integer` | `minItems`, `maxItems` | List with add and remove |
| `array` whose `items` declare `enum` | `minItems`, `maxItems` | List with a menu of those values to add. It keeps their order and can repeat one |
| `array` of `boolean` | `minItems`, `maxItems` | The same list, with a menu of **On** and **Off** |
| `array` of objects whose `items` declare `properties` | `minItems`, `maxItems` | Labelled fields grouped by item |
| `object` with `entries` | | Paired inputs for text keys and values |
| Other arrays and objects | `minItems`, `maxItems` for an array | JSON editor |

- Any type can declare `enum`, which renders a menu of those values.
- `items` declares an array's item `type` and optional `enum`. For object items, `items.properties` names the scalar settings inside each item.
- `entries` gives `key` and `value` a `title` each. The `value` can also declare a string `format`.
- `title` (at most 100 characters) labels the control, and `description` (at most 300) explains it. Without a title, the setting's key is the label.
- A setting key starts with a letter and continues with letters, digits, `.`, `_` or `-`, at most 64 characters.
- There is no default value in the schema. A setting no one has set is absent, so choose your fallback in code or ask the service owner to set it for the team.

### Rules across settings

Each entry in `constraints` compares two settings, once both have a value. Give each a `message` that tells the user what to do.

| `kind` | Refuses |
| --- | --- |
| `in_list` | `setting` when its value is not in the array `listSetting` |
| `lte` | `setting` when it is greater than `limitSetting` |
| `forbid_when` | `setting` equal to `forbiddenValue` while `whenSetting` equals `equals` |

The [JSON Schemas](contracts-and-schemas.md) have every member.

### Check the form of a text

Set `format` on a `string` to use `email`, `uri`, or `multiline`. An email needs one `@` with text on both sides. A URI needs a scheme and the rest of the address. Both forbid whitespace. Multiline shows a taller input. T3 Code trims text typed or pasted into a formatted or patterned field before checking it.

A `string` can have a `pattern`, a regular expression that the whole value has to match, with a `patternHint` that people read when it does not:

```json
"ticket": { "type": "string", "title": "Ticket prefix", "maxLength": 20, "pattern": "[A-Z]{2,10}-", "patternHint": "Two to ten capital letters and a dash." }
```

Kiroshi gives the patterns of a plugin 0.1 seconds together and refuses what it could not check in that time. So do not repeat something that repeats itself, such as `(a+)+`, and give the setting a `maxLength`.

A setting has a `pattern` or an `enum`, not both.

### Ask each user, or only service owners

Most settings have a value for the team that each person can change. Two kinds differ:

```json
"configuration": {
  "title": "Releases",
  "settings": {
    "name": { "type": "string", "title": "Your name in the calendar", "own": true, "suggest": "account.name", "minLength": 1 }
  },
  "ownerSettings": {
    "project": { "type": "string", "title": "Project", "maxLength": 20 }
  }
}
```

- **`own`** marks what is each person's by nature, such as a name. The team cannot set it. `suggest`, with `"account.name"` or `"account.email"`, fills the empty field from their sign-in, and they save it.
- **`ownerSettings`** are for service owners alone. They [set them](manage-plugins-and-policies.md#set-a-plugins-values-for-everyone) on your plugin's page, your backend reads them, and nobody else learns that they exist.

Kiroshi keeps all settings as plain text, so none is a place for a password or a token.

### Say when a person is ready

When your plugin needs something from each person, export `checkSetup` from your JavaScript backend:

```js
export function checkSetup({ settings, owner }) {
  if (!owner.project) return "Ask a service owner to set the project.";
  if (!settings.name?.trim()) return { name: "Enter the name that others see in the calendar." };
  return true;
}
```

Answer `true`, a message for the whole form, or messages by the names of settings. When a team requires your plugin, a person comes to T3 Code only once the answer is `true`, and until then Kiroshi asks them for the settings that your answer names, and for no others. So name everything that is missing or wrong in one answer, and only what your plugin cannot work without. A name that `suggest` filled in counts as missing until the person saves it. With a message for the whole form, Kiroshi shows all settings. Without `checkSetup`, everyone is ready.

Kiroshi asks when a person signs in or turns the plugin on, before it saves a change to your settings, and after the team's settings or the plugin's version changed. On saving, `settings` has the values as they would be, and a message keeps them from being saved. The Controller runs the check, also for a plugin that works beside servers, and gives it five seconds. A slow or failed check locks out nobody who was ready.

Only the person reads the messages. Service owners see who has finished.

When the answer can change for another reason, list `setup.changed` in `uses` and yield `["setup.changed", {}]` in an operation. Kiroshi then asks again for the person who called it, or for everyone when there was none.

## 2. Read the settings in the backend

`config.read` gives the settings of the person who began the call, or the team's when no person did. `settings` has only what somebody has set, so choose a fallback for the rest. `owner` has the owner settings: do not return them to people who should not know them.

```js
// backend.mjs
const CALENDARS = ["Storefront", "Mobile apps"];

export function invoke() {
  return [1, { operation: "config.read", input: {} }];
}

export function resume({ result, error }) {
  if (error) return [2, { code: "example.releases/settings-unavailable", message: "The settings could not be read. Try again." }];
  return [0, { calendars: CALENDARS, chosen: result.settings.calendar ?? CALENDARS[0] }];
}
```

In a tool for agents, `await kiroshi("config.read", {})` gives the same.

In the frontend, `host.getSettings()?.effective` has the person's settings, and `host.onSettingsChange(listener)` tells of changes.

## 3. Add a panel, when a form is not enough

Kiroshi can draw a list of choices only when the manifest names them. For choices that your plugin has to look up, such as the calendars that a server knows, add a `settings-section`. It stands on your plugin's page, below the settings that Kiroshi draws:

```js
// frontend.mjs
export default {
  pluginId: "example.releases",
  contractVersion: "1.4",
  contributions: [
    {
      point: "settings-section",
      id: "calendars",
      title: "Calendars",
      manages: ["calendar"],
      mount({ element, scope, host, signal }) {
        let latest = 0;
        async function draw({ settings, targets }) {
          const asked = ++latest;
          try {
            const buttons = [];
            for (const { target, status } of targets) {
              if (target.kind !== "agent" || status !== "active") continue;
              /** @type {{ result: { calendars: string[] } }} */
              const { result } = await host.callOperation("example.releases/v1/calendars", { target: { kind: "server", environmentId: target.environmentId }, input: {}, signal });
              for (const calendar of result.calendars) {
                const button = host.parts.button({ label: calendar, activate: () => void choose(calendar) });
                button.setAttribute("aria-pressed", String(calendar === settings.effective.calendar));
                buttons.push(button);
              }
            }
            // Another answer can be newer than this one.
            if (asked === latest && !signal.aborted) element.replaceChildren(...buttons);
          } catch (error) {
            if (asked === latest && !signal.aborted) host.reportError(error.message);
          }
        }
        async function choose(calendar) {
          const saved = await host.updateSettings({ calendar });
          if (saved.ok === false) host.notify({ type: "error", title: "The calendar was not saved.", description: saved.message });
        }
        void draw(scope);
        return { update: (next) => void draw(next) };
      },
    },
  ],
};
```

`manages` names the settings that your panel draws, so that Kiroshi leaves them out above. When your panel cannot show, Kiroshi draws them again.

| Member of `scope` | What it has |
| --- | --- |
| `settings.effective` | The values that apply, by name |
| `settings.provenance` | Where each value comes from: `layerKind` is `base` for the team's and `personal` for the person's own |
| `settings.conflicts` | Why some saved values are not in use |
| `targets` | The places where your plugin runs for this person, each with a `target`, a `status` and the server's name in `target.label` |

`host.updateSettings(values, { reset })` saves the person's own values in one step and takes the ones named in `reset` away. `host.resetSetting(name)` does the last for one. Both answer `{ ok: true, settings }` or `{ ok: false, code, message }` and never throw. With `revision_conflict`, another window saved first: the newest settings arrive through `update`.

## 4. Change the settings in a later version

- Adding a setting or loosening a limit affects nobody.
- Tightening a limit, taking an `enum` value away or adding a rule can refuse what people saved. They keep their last valid settings and are asked to correct the value. Your backend never gets the refused one.
- For another `type`, use a new name.
- Kiroshi refuses a version that contradicts a value which the team has set, and keeps the version that works.

## Check it

[Add the folder](first-plugin.md#4-try-it) on your Controller and let it run on a server. In **Settings → Plugins**, your plugin has the settings from the manifest and the two calendars below them. On the Controller, its page has the same settings under **Settings**, for the team.
