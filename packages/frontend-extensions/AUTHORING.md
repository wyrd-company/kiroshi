# Frontend plugin authoring guide

This guide explains how to author, package, register, and wire a Kiroshi frontend plugin across all eight Desktop UI extension points using the [frontend extension contract](../../docs/specifications/frontend-extensions.yml) and live Kiroshi service operations.

## Package manifest

Declare your browser entry point under `kiroshi.frontend.module` in `package.json`. List everything the plugin uses in `kiroshi.uses`. Kiroshi refuses undeclared access. If your package includes a backend, use `backendContract` `1.6` with this list. Each operation names the access it needs in its own `access` list.

```json
{
  "name": "@example/notes",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.notes",
    "hostApi": "^1.0.0",
    "uses": ["state.read"],
    "frontend": {
      "module": "frontend.mjs"
    },
    "backend": {
      "runtime": "javascript",
      "module": "backend.mjs",
      "backendContract": "1.6",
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

A browser bundle must be a self-contained ES module whose default export satisfies `FrontendPluginDefinition`. The Controller serves only the declared `kiroshi.frontend.module` file from the verified tarball (undeclared helper files in the package are not served). Import only types (`import type { FrontendPluginDefinition } from "@wyrd-company/kiroshi-frontend-extensions";`) so the emitted JavaScript has zero runtime imports of upstream T3 Code modules, Node built-ins, or credentials.

## When a bundle loads

An owner sees what the plugin uses before adding it and what an update adds before installing it. [Adding or updating the plugin gives consent](../../docs/decisions/adding-a-plugin-is-the-consent.yml). People accept the owner's choices when they switch to Kiroshi. They can turn off any plugin the owner has not required or return to T3 Code's own frontend.

The Kiroshi Controller serves a plugin's verified, SHA-512-pinned browser bundle and activates its contributions for a signed-in person when all of the following hold:

- The service owner has trusted and pinned the package version and startup validation passed.
- At least one policy binding assigns the plugin to a target the user can use (the Controller, or a ready Kiroshi Agent whose server the user has paired).
- The plugin is on for that person. An optional plugin starts working as soon as they turn it on.

Kiroshi fetches and registers no plugin bundles while signed out.

## Declaring extension points

Every contribution declares a unique `id` within the plugin, a human-readable `title`, an optional integer `order` (`-1000` to `1000`, default `0`), and its lifecycle function (`mount` for views, `items` for menus or `observe` for thread fields):

| Point | Placement | Scope / context | Instance lifetime |
| --- | --- | --- | --- |
| `sidebar-page` | Icon in the sidebar's row of icons, opening `/kiroshi/<pluginId>/<pageId>` in the main area | `location` (`path`, `search`) | One per page visit; updated when route path or search changes |
| `thread-details-widget` | Block inside the stock thread details card | `thread`, `project`, `isServerThread` | One per card; updated when the active thread changes |
| `right-panel-tab` | Tab in the stock right panel beside the conversation | `thread`, `project`, `isServerThread`, `visible` | One per open tab and thread; disposed when switching threads |
| `thread-field` | Value for each listed thread, on its row and in T3 Code's filter menu | `threads`, `sink`, `signal`, operation hooks | One per field while the sidebar lists threads |
| `settings-section` | Panel on the plugin's page in **Settings → Plugins**, after its schema-driven settings | `pluginId`, `settings`, `targets` | One while the page is open; updated when the plugin's settings, conflicts or targets change |
| `composer-button` | Button beside the attach button of the message box, or an entry in the Kiroshi menu there | `thread`, `project`, `isServerThread` | One per opening of its popup; updated when the message box moves to another thread |
| `message-check` | An answer for each message the user sends, and choices above the message box | `thread`, `project`, `isServerThread`, `limitReached`, `message` | One per message box and the thread it shows; updated when a message is asked about |
| `message-action` | Under a message, beside its actions | `thread`, `message` with `messageId`, `role` and `text` | One per rendered message, updated as text changes |
| `thread-header` | Beside the thread details button | `thread`, `project`, `isServerThread` | One per thread header |
| `composer-below` | Below the message box on `side` (`left` or `right`) | `thread`, `project`, `isServerThread` | One per message box |
| `composer-above` | A notice above the message box that cannot hold a send | `thread`, `project`, `isServerThread` | One per message box |
| `cite-button` | A button with an `icon` in the comment editor | `thread`, `project`, `isServerThread` | One per opening of the popup |
| `thread-menu` | Actions on one thread in the sidebar | `thread`, `project`, `isServerThread` | One per opening of the menu |
| `group-menu` | Actions on a group in the sidebar | `groupId`, `threads` | One per opening of the menu |

Kiroshi uses each contribution’s title for its switch under **Where it shows** in **Settings → Plugins**. Keep the ID stable so a person’s choice survives an update. With contract `1.4`, set `startsHidden: true` to show a place only after someone switches it on. Settings sections and message checks have no visibility switch.

Kiroshi ignores `sidebar-widget` in bundles through contract `1.3` and loads their other contributions. Remove it before moving to `1.4`.

`settings-section` arrived with contract version `1.1`, so a bundle that contributes one declares `contractVersion: "1.1"` or later. Its host adds `updateSettings(patch, { reset })` and `resetSetting(key)`, which save to the user's personal configuration layers and answer with a result instead of throwing. [Add settings to a plugin](../../docs/user/plugin-settings.md) walks through a complete package with declared settings, a backend that reads them through `config.read`, and a panel.

## Adding a surface to the right panel

A `right-panel-tab` appears after T3 Code’s surfaces in **Open a surface** and **+**. With `contractVersion: "1.4"`, give it a standalone SVG `icon` and request a shortcut with `letter: "K"`. Both are optional. The [typed example](fixtures/places.ts) shows the declaration.

Use one color on a 24 by 24 grid with strokes 2 units wide. Kiroshi draws the image as a mask in the list, menu and tab. When you omit it, Kiroshi uses the package icon, then a puzzle piece if neither is available.

The letter is a single ASCII letter, compared without regard to case. T3 Code reserves its letters even for disabled surfaces. The first plugin surface in registration order (by `order`, plugin ID, then contribution ID) gets each remaining letter. The picker handles the key outside editable fields. Your plugin needs no keyboard listener.

Kiroshi leaves 6 pixels around your content, as T3 Code does around **Linked items**. `parts.row` adds 8 pixels of its own there, so its icon and text line up with T3 Code's. Give a heading, a form or anything else that is not a row 8 pixels at each side.

## Drawing in thread details

Mount your content directly into `element`. The card supplies the same left and right inset as T3 Code's controls and separates each visible widget with a divider. Leave off outer margins and padding. When there is nothing to say, use `element.replaceChildren()`. Even a widget that appears later can leave the card completely empty in the meantime.

Use `host.parts` in a view to get T3 Code's controls and theme. The helpers are optional. You can draw your own content or mix it with the parts. Use the parts in the document's light DOM so the app's styles reach them. A plugin with a shadow root supplies its own styles.

```ts
mount({ element, host }) {
  const parts = host.parts!;
  const more = element.ownerDocument.createElement("div");
  more.textContent = "Resets Friday at noon";
  element.append(parts.row({
    icon: chartSvg,
    label: "Storefront",
    value: "18 of 30%",
    details: more,
  }));
}
```

- `row()` gives you an empty line to fill. You can pass `icon` (an SVG string), `label` and a smaller `value`. Long labels and values have an ellipsis and the full text in their tooltip. Pass `title` when the label needs more words, such as `Commits as Ana Lee` for a label with only the name. It takes the label's place in the tooltip, and assistive technology reads it as the row's description. Append the row directly to `element` so the hover area reaches the same edges as the rows above it.
- Pass an element as `details` to put it below the label. The row shows and hides it, updates `aria-expanded` and turns the last arrow from right to down. Add `expanded: true` to start open.
- Use `action: parts.iconButton("Pin budget", pinSvg, pin)` in place of a value. The button sits before the arrow and works independently of the disclosure. The title is both tooltip and accessible name.
- Use `tone: "warning"` or `tone: "error"` to color the icon and value. With no value, the label takes the tone. Include words that explain the problem.
- Use `href` for a row that opens a web address. It is a real link, as [Links and forms](#links-and-forms) describes. It can have a value or an action beside it.
- Use `activate` for a plain button or add `menu: true` for a menu trigger. Its last arrow always points down. If you manage a disclosure yourself, pass `expanded` with `activate` and update the trigger button's `aria-expanded` when the content changes.
- `parts.menu(anchor, items)` tracks the menu trigger's `aria-expanded`. Each item takes a title, an optional SVG icon and an optional `checked` state. Supply `run` for an action or `items` for one level of actions below it.
- Use `parts.popup(anchor, content)` for your own content. A plain text or search input uses the popup's frame. Both overlay helpers return a function that closes the overlay. A second press on the anchor or Escape closes it and returns focus to the anchor. Ending the mount closes it too.

```ts
const row = parts.row({
  icon: chartSvg,
  label: "Choose budget",
  menu: true,
  activate() {
    parts.menu(row, [{
      title: "Storefront",
      icon: chartSvg,
      items: budgets.map((title) => ({
        title,
        checked: title === current,
        run: () => choose(title),
      })),
    }]);
  },
});
element.append(row);
```

### Links and forms

These parts work in every view, not only in thread details. Use them where they fit and draw the rest yourself.

```ts
mount({ element, host }) {
  const parts = host.parts!;
  const form = element.ownerDocument.createElement("form");
  form.noValidate = true;
  const address = parts.textField({ label: "Address" });
  address.input.placeholder = "https://";
  address.input.inputMode = "url";
  address.input.oninput = () => address.setError("");
  const name = parts.textField({ label: "Name", hint: "If empty, it is the address." });
  form.append(
    address.element,
    name.element,
    parts.button({ label: "Cancel", weight: "quiet", activate: () => form.remove() }),
    parts.button({ label: "Save", weight: "main" }),
  );
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!/^https?:$/.test(URL.parse(address.input.value)?.protocol ?? "")) {
      address.setError("An address starts with https:// or http://.");
      address.input.focus();
      return;
    }
    form.replaceWith(parts.row({ icon: linkSvg, label: name.input.value || address.input.value, href: address.input.value }));
  };
  element.append(form);
}
```

- **A row with `href`** opens where the person's T3 Code opens links: in its browser beside the thread or in their own, as they chose, and a pull request or an issue of an open project in its own tab. A middle click, a click with a modifier key and the link's menu work as on a link in a conversation. The tooltip has the label and the address. Only `http` and `https` make a link. With any other address the row is plain text, so one bad address in your data does not break the list.
- **`host.openLink(url)`** does the same from your own code, such as for a menu entry or a link you draw yourself. Call it only for something the user just did. Kiroshi reports any other kind of address in the browser console and opens nothing.
- **`parts.button({ label, activate, weight })`** returns a button with text. Without `activate` it submits its form, also when the user presses Enter in a field. `weight` is `main` for the one action the form is about, `quiet` for the way back and `normal` for the rest. Set the button's own `disabled` while it cannot be used.
- **`parts.textField({ label, hint, value })`** returns `{ element, input, setError }`. Mount `element`. `input` is the real input: read its `value`, listen to it, focus it and set attributes such as `placeholder`, `maxLength` and `autocomplete` on it. `setError(message)` puts the message below the input, marks the input as invalid and has it read out. `setError("")` takes it away. The label, the hint and the message are already connected for assistive technology.

Lay the parts out with your own CSS. There is no part for a whole form, a choice or a dialog.

### Check your widget beside T3 Code's rows

The [picture check](../../derivation/web/kiroshi/details-pictures.browser.test.tsx) mounts your widget under T3 Code's own controls in Chromium. It uses a 1024 × 720 desktop viewport, checks the card for horizontal overflow and saves each state in light and dark. Compare the last arrow with the branch selector and the expanded text with the label above it. Use a disposable [Kiroshi build checkout](../../derivation/README.md#build-it). Set `WEB` to the absolute path of its `source/apps/web` directory. The checkout needs its pinned dependencies and Playwright Chromium installed.

From your plugin repository, bundle a self-contained `widget.mjs` for the browser. Export a default object with one entry per state. Give each a unique lowercase name starting with a letter, using letters, digits and hyphens. Each entry has a normal widget `mount` and can have an async `show(element)` to drive a control or wait for the result. Use your real mount with made-up data. Stub the operations that supply that data. The check runs without a Controller.

```js
const mount = ({ element, host }) => {
  const row = host.parts.row({ label: "International delivery", value: "18 of 30%" });
  element.append(row);
};

export default {
  "delivery-budget": { mount },
  "no-budget": { mount() {} },
};
```

```sh
mkdir -p "$WEB/src/kiroshi/host/widget-pictures"
cp widget.mjs "$WEB/src/kiroshi/host/widget-pictures/"
pnpm --dir "$WEB" exec playwright install --only-shell chromium
VITE_KIROSHI_PICTURES=plugin pnpm --dir "$WEB" exec vp test run src/kiroshi/host/details-pictures.browser.test.tsx
```

Look in `$WEB/src/kiroshi/host/pictures/` for `delivery-budget-light.png`, `delivery-budget-dark.png` and the other states. Include closed, open, long, failed and empty examples when they apply. Check that both edges line up, the last arrow is visible and an empty widget leaves no divider. The check includes Kiroshi's own examples. Use `VITE_KIROSHI_PICTURES=1` to run those without supplying a module.

## Opening a page from the sidebar

A `sidebar-page` gets an icon after T3 Code's own in the row at the bottom of the sidebar. Since contract version `1.3` it declares the icon:

```ts
{
  point: "sidebar-page",
  id: "plan",
  title: "Releases",
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 5h16v3H4zm0 5h16v3H4zm0 5h10v3H4z"/></svg>',
  mount({ element }) {
    element.append("What goes out when");
  },
}
```

- **Icon:** the same kind of SVG as for a [message box button](#adding-a-button-to-the-message-box). Draw it on a 24 by 24 grid with lines 2 wide, as T3 Code's icons are, and Kiroshi gives it their size and color.
- **Title:** it is the icon's tooltip and accessible name, and the page's heading.
- **Opening and leaving:** Kiroshi marks the icon while your page is open. Pressing it again returns the user to their last thread.
- **Placement:** users can always reach your page from the row, but its icon is not always visible. When there are more pages than fit, Kiroshi moves the last ones by `order` into one menu.

### Putting a dot on the icon

With frontend contract `1.4`, add `observeDot` beside `mount`. It runs even when nobody has opened the page. Read the current value each time it starts, including after a reload. In this example your `releases` store exposes the number ready to ship and a subscription that returns a function to unsubscribe.

```ts
observeDot({ setDot, signal }) {
  const refresh = () => {
    const count = releases.ready();
    setDot(count > 0, `${count} ready to ship`);
  };
  refresh();
  const stop = releases.subscribe(refresh);
  signal.addEventListener("abort", stop, { once: true });
},
```

`setDot(true)` keeps the page title alone. Text after the boolean joins the title in the tooltip and accessible name. Call `setDot(false)` to clear the dot. Opening the page does not clear it. When the page moves into the menu, both the menu button and the entry show the dot.

The context includes `signInSignal` and the same operation, target and settings helpers as a thread field. Kiroshi stops the observation and aborts `signal` when the page is hidden, the plugin stops, the sign-in ends or the observer fails. A promise returned by `observeDot` is for startup and has ten seconds to settle.

## Adding a field to the threads

A `thread-field` gives each thread a value. T3 Code's filter menu, beside the thread search, then has a section to filter by it, and one to group by it. Since contract version `1.3` a field also says how it is shown:

```ts
{
  point: "thread-field",
  id: "release",
  title: "Release",
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l8 14h-5v6H9v-6H4z"/></svg>',
  singular: "release",
  plural: "releases",
  valueType: "choice",
  choices: [{ value: "none", label: "Unplanned" }],
  capabilities: ["display", "group", "filter"],
  observe({ threads, sink, signal, callOperation }) {
    let listed = threads;
    const show = async () => {
      const { result } = await callOperation!<{ releases: { value: string; label: string }[]; byThread: Record<string, string> }>(
        "example.releases/v1/plan", { target: { kind: "controller" }, input: {}, signal });
      sink.setChoices!([...result.releases, { value: "none", label: "Unplanned" }]);
      sink.set(listed.map((thread) => ({ thread, value: result.byThread[thread.threadId] ?? "none" })));
    };
    void show();
    return {
      update(next) {
        listed = next;
        void show();
      },
    };
  },
}
```

- **Names:** Kiroshi puts `singular` and `plural` into phrases such as "All releases", "Grouped by release" and "Show the release on each thread". Write them as they stand within a sentence.
- **Choices:** `sink.setChoices(choices)` replaces them while the field runs. Declare a new choice before you give it to a thread, because a value that is not a choice fails the field. A thread whose choice is gone has no value until you give it one, and a filter that a user set on that choice is gone with it. So call it once you know the whole list, and not with a part of it while the rest loads.
- **Which threads:** you get the threads the sidebar lists. While the user filters by your field, you get every thread the filter decides on, which can be many more. `update` tells you of each change.
- **Values:** users filter by the choices of a `choice`, by yes and no of a `boolean`, and by the values their threads have of a `text`, up to 50 of them. A `number` can show and group, and has no filter.
- **On each row:** a row has room for one field. The first one by `order` shows until the user chooses another.

A page or field written for an earlier version works as it is. It has a general icon, and its `title` stands in for the names.

## Adding a button to the message box

A `composer-button` opens a popup beside the message the user is writing. It arrived with contract version `1.2`. Kiroshi draws the button, places it and opens the popup, and your `mount` fills it:

```ts
{
  point: "composer-button",
  id: "greet",
  title: "Greetings",
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v12H8l-4 4z"/></svg>',
  mount({ element, scope, host }) {
    const button = element.ownerDocument.createElement("button");
    button.type = "button";
    button.textContent = "Say hello";
    button.onclick = () => {
      host.insertComposerText!("Hello!", { thread: scope.thread });
      host.close();
    };
    element.append(button);
    return { focus: () => button.focus() };
  },
}
```

- **Placement:** users can always reach your button from the message box, but its icon is not always visible. When space is short, Kiroshi moves buttons into its own menu, starting with the last ones by `order`.
- **Icon:** use a standalone SVG with its `xmlns` and `viewBox`, well-formed and at most 8192 bytes in UTF-8. An SVG file's text works as it is, including its XML declaration. Kiroshi draws its shape in one color that fits the theme, so colors in the image are ignored and only its opacity counts.
- **Popup:** `mount` runs each time the popup opens, and `dispose` each time it closes. Keep anything you need next time outside the instance. Inserting text leaves the popup open, so call `host.close()` when you are done.
- **Focus:** return `focus` to put the cursor in your search field or first control when the popup opens.
- **Forms and drops:** nothing submitted or dropped in the popup reaches the user's message. Handle `submit` and `drop` events yourself.

## Actions in the conversation

Declare `contractVersion: "1.4"` for the [conversation examples](fixtures/places.ts). In a `message-action` mount, check `scope.message.role` (`user` or `assistant`) and the message text before adding a button. Leave `element` empty when the action would do nothing. Use `host.parts.iconButton(title, icon, activate)` for the size, hover and tooltip of the controls in that row. If you implement `update`, repeat the check there as the answer grows. Without `update`, the host remounts the view.

Use the same picker for `composer-button` and `cite-button`. In a citation, `host.readComposerText()` reads the comment and `host.insertComposerText(text)` inserts before its selection. Neither call changes the quote or sends a message. Call `host.close()` to return to the comment.

For `thread-menu` and `group-menu`, return entries synchronously from `items({ scope, host, signal })`. Each entry has a `title` and either `run()` or one level of child actions in `items`. Set `checked` only on actions with `run()`. Group menus show an optional SVG `icon`. Thread menus ignore it to keep the labels aligned with T3 Code’s entries. Return `[]` for no entry. Pass the captured thread or group members to your operation. The group includes loaded threads across shelves. Return a promise for asynchronous work so the signal remains live until it finishes.

## Checking a message before it is sent

A `message-check` is asked about each message before it leaves the message box, and can keep it there under choices of its own. It arrived with contract version `1.3` and needs `message.check` in `kiroshi.uses`. Without that declaration Kiroshi leaves it out. [Check a message before it is sent](../../docs/user/check-messages.md) builds a complete plugin and lists what you can rely on. The [example plugin](../../derivation/web/message-check/example.fixture.ts) of the browser tests uses all of it: another provider, choices for a thread without a message, and a message for the turn in progress.

## Calling live operations and targeting

View contributions receive `host.callOperation`, `host.activeTargets`, and `host.onActiveTargetsChange` on `MountContext.host`. Thread fields receive the same optional functions directly on `FieldContext`. The host runtime attaches the user's Kiroshi bearer session, sends its `Kiroshi-Api-Version`, and automatically cancels in-flight calls and unsubscribes target listeners when the contribution is disposed, fails, or is suspended.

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
        let currentThread = scope.thread;
        let requestSeq = 0;

        const render = async () => {
          const seq = ++requestSeq;
          const thread = currentThread;
          const target = host.activeTargets ? targetForThread(thread.environmentId, host.activeTargets) : null;
          if (!target) {
            if (seq === requestSeq && !signal.aborted) {
              element.textContent = "This plugin is not active on the thread's server.";
            }
            return;
          }
          try {
            const reply = await host.callOperation!<{ text: string }>("example.probe/v1/echo", {
              target,
              input: { mode: "direct", text: thread.threadId },
              thread,
              signal,
            });
            if (seq !== requestSeq || signal.aborted) return;
            element.textContent = reply.result.text;
          } catch (error) {
            if (seq !== requestSeq || signal.aborted) return;
            element.textContent = error instanceof Error ? error.message : "Operation unavailable.";
          }
        };

        await render();
        host.onActiveTargetsChange?.(() => {
          void render();
        });
        return {
          update(next) {
            currentThread = next.thread;
            void render();
          },
        };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
```

For Controller-bound plugins, pass `target: { kind: "controller" }`. For Agent-bound plugins (such as standalone WebAssembly backends requiring `server-host`), read `activeTargets()` or use the active thread's `environmentId` with `target: { kind: "server", environmentId }`. Whether a backend runs in JavaScript or standalone WebAssembly, frontend contributions call its published operation name identically.

From contract `1.4`, `host.onDataChange?.(of, listener)` tells a view that its plugin's data was written, by anybody. `of` names whose data: `{ owner: "thread", thread }`, `{ owner: "thread" }` for any thread, `{ owner: "team" }` or `{ owner: "person" }`. The listener gets nothing, so call your operation again in it. Fields and `observeDot` have it on their context. [Show changes at once](../../docs/user/author-plugins.md#show-changes-at-once) has an example.

## Inserting text into the message box

`host.insertComposerText(text, { thread })` puts text at the cursor of the message box beside your contribution and focuses it. It never sends the message and never removes selected text. It arrived with contract version `1.2`: declare `contractVersion: "1.2"`, or declare an earlier version and check that the member exists.

```ts
button.onclick = async () => {
  const thread = scope.thread;
  const prompt = await loadPrompt();
  const result = host.insertComposerText!(prompt, { thread });
  if (!result.ok) status.textContent = result.reason === "other-thread" ? "You moved to another thread." : "The message box is not available.";
};
```

Call it only when the user asks for it. Pass `thread` whenever you wait for something first, so the text cannot land in a thread the user opened in the meantime. The call answers `no-composer` when the user cannot reach a composer: on a sidebar page, which replaces the conversation, and while Settings, a maximized right panel or a dialog covers it. In a narrow window the right panel and the sidebar open over the conversation, so contributions in them cannot insert there. The [runtime design](../../docs/technical-designs/frontend-extension-runtime.yml) lists every reason.

## Acting in T3 Code

These calls also arrived with contract version `1.2`. Like inserting text, they are for something the user just did in your contribution, not for mounting or updating.

| Call | What it does |
| --- | --- |
| `host.readComposerText({ thread })` | Returns the unsent text of the message box beside your contribution, as `{ ok: true, text }`. It refuses with `no-composer`, `other-thread` or `disposed`, under the same rules as inserting. It reads once: there is no feed of what the user types. |
| `host.openPanelTab(tabId, { thread })` | Opens one of your plugin's `right-panel-tab` contributions in a thread's right panel, or shows it when it is already open. |
| `host.openFile(path, { thread, line })` | Opens a file in a thread's right panel. `path` is relative to the thread's workspace and stays inside it. |
| `host.openLink(url)` | Opens an `http` or `https` address where T3 Code opens links. Since `1.4`. See [Links and forms](#links-and-forms). |
| `host.notify({ type, title, description })` | Shows a notification. `type` is `info`, `success`, `warning` or `error`. Both texts are plain text. |
| `host.startThread(project, { prompt })` | Opens a draft in a project with your prompt in it, for the user to send. It never sends it. |

```ts
button.onclick = async () => {
  if (!scope.project) return;
  const result = await host.startThread!(scope.project, { prompt: "Review the open pull requests." });
  if (result.ok && !result.promptUsed) host.notify!({ type: "warning", title: "The new thread already had text in it." });
};
```

T3 Code never overwrites what the user wrote. When a project's draft already holds text, `startThread` opens another draft. `promptUsed` is `false` when the draft it opened holds other text, so your prompt was left out. `openPanelTab` and `openFile` change the right panel of the thread you name and do not switch to that thread: call `host.openThread(thread)` for that. A tab ID your plugin does not have, a path outside the workspace, an address that is not `http` or `https` or a notification without a title opens nothing and is reported in the browser console.

## Lifecycle, hiding, failures, and cleanup

A module can outlive the sign-in that loaded it. [Keep cached data within one sign-in](../../docs/user/author-plugins.md#keep-cached-data-within-one-sign-in) explains when to clear it with `signInSignal` (contract `1.4`).

- Always honor `signal` (`AbortSignal`) in asynchronous work and event listeners, and return a `dispose()` handler for any timers or subscriptions you create. Never attach global listeners to `window` or `document`, so stock Desktop keyboard shortcuts continue working.
- Handle operation errors (`denied`, `unavailable`, `interrupted`, `timeout`, `backend_failed`) in place or call `host.reportError(message)` (or `sink.fail(message)` for thread fields) so the host displays an accessible failure notice with a control to try again, while neighboring contributions and stock controls stay usable. The notice stands in place of a tab, page, popup or settings section. For a widget or thread field it stands on the plugin's page in **Settings → Plugins**, and nothing is left where it was.
- Hiding a widget in the Desktop UI unmounts only that widget contribution; the plugin stays enabled and its authorized operations remain available to other contributions and callers.
- Turning off a plugin, removing its last policy binding, revoking package trust or signing out removes its contributions. Kiroshi also suspends views and fields while it cannot reach the Controller.

## Testing locally

1. Validate your declaration and contract types against [`@wyrd-company/kiroshi-frontend-extensions`](README.md) with `pnpm --dir packages/frontend-extensions run check`.
2. Stage, trust, pin, and bind your local package directory in the Kiroshi Controller (`POST /api/plugins/stage`, `POST /api/plugins/trust`, `POST /api/v1/changes`), turn it on if it is optional, and verify live activation and multi-user isolation with `node --test packages/service/test/frontend-activation.test.mjs`.
