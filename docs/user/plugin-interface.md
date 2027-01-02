---
title: Show a plugin in T3 Code
product: kiroshi
order: 12
---

# Show a plugin in T3 Code

A plugin's frontend draws what it wants in the places that T3 Code gives it. Kiroshi adds ready-made parts that look like T3 Code's own. This page has the places, the parts and what makes a plugin look like it belongs. It assumes that you have written [your first plugin](first-plugin.md).

The frontend is one ES module. Name it in `kiroshi.frontend.module` of `package.json`. Kiroshi loads this file alone, so bundle whatever it needs. Its default export names your plugin, `contractVersion: "1.4"` and its `contributions`, one for each place. [The popup of a thread](#in-the-popup-of-a-thread) and [the menu of a link](#in-the-menu-of-a-link) need `contractVersion: "1.5"`. A plugin with `contractVersion: "1.5"` also declares `"hostApi": "^1.1.0"` in `package.json`, and one with `1.4` or earlier keeps `"^1.0.0"`, because each Kiroshi release that raises the frontend contract [raises the host API minor version](author-plugins.md#choose-the-host-api).

## What makes it look right

**Every element earns its place.** T3 Code's window is small, other plugins share it, and people look at it all day. For each thing that you draw, ask what a person would do differently without it. When the answer is nothing, take it out.

- **Show the thing itself:** the name, the budget, the link. Do not explain your plugin where it works, and do not show that it runs.
- **Nothing to say, nothing there.** Leave out "None yet" and "Not started" in small places. A surface that a person opened may say that it is empty.
- **One line at rest.** A press can show more.
- **Color means that something is wrong** or waits for the person, and the words say it too.
- **A failure says what failed and offers the way on,** in the same place.
- **Start with the thread.** What is made in a thread belongs to everyone in it, what is about no single thread belongs to the team, and only what is theirs by nature, such as a name, belongs to a person.

None of this is enforced. You know what your people need.

## Choose a place

Pick the place where a person is when they need the thing, and as few places as do the job.

![T3 Code with a number at each place that a plugin can use](assets/plugin-places-map.png)

| | Place | `point` | What belongs there |
| --- | --- | --- | --- |
| 1 | Thread details | `thread-details-widget` | What is true of this thread and worth a line all the time |
| 2 | Side panel | `right-panel-tab` | A whole list, or a tool that a person works in |
| 3 | Thread list | `thread-field` | One short value that tells threads apart |
| 4 | Sidebar icons | `sidebar-page` | A page that is about no single thread |
| 5 | Message box | `composer-button` | Something that helps to write the message |
| 6 | Below the message box | `composer-below` | What the next message will run with, such as a budget |
| 7 | Above the message box | `composer-above` | Something about the conversation that cannot wait. It never holds a message |
| 8 | Under a message | `message-action` | An action on that message, shown only when it applies |
| 9 | Beside the panel buttons | `thread-header` | What a person opens many times a day |
| 10 | Popup of a thread in the sidebar | `thread-hover-widget` | What a person wants to know before opening a thread. For reading only |
| | Comment on a cited text | `cite-button` | The same help as in the message box |
| | Menu of a thread or a group | `thread-menu`, `group-menu` | An action that is needed now and then |
| | Menu of a link | `link-menu` | An action on that link |
| | Before a message is sent | `message-check` | A reason to hold this message, as [Check a message before it is sent](check-messages.md) describes |
| | Settings | `settings-section` | What a person sets once, when [declared settings](plugin-settings.md) are not enough |

Every contribution has a `point`, an `id` and a `title`. People turn places on and off by the `title`, under **Where it shows** on your plugin's page in Settings, so name the place or what it shows. A `composer-button` and a `cite-button` say **Message box** and **Cite window** there by themselves. When two other places have the same title, the switch says the place first, such as **Thread details: Budget**. Keep the `id`, so that their choice survives an update. Two more members are optional: `order`, from -1000 to 1000, decides who comes first, and `startsHidden: true` keeps a place off until a person switches it on.

## Draw in a place

Most places have a `mount` that fills an element:

```js
{
  point: "thread-details-widget",
  id: "budget",
  title: "Budget",
  async mount({ element, scope, signal, host }) {
    /** @type {{ result: { budget?: { name: string, used: string } } }} */
    const { result } = await host.callOperation("example.budget/v1/read", { target: { kind: "controller" }, thread: scope.thread, input: {}, signal });
    if (result.budget) element.append(host.parts.row({ icon, label: result.budget.name, value: result.budget.used }));
  },
}
```

- **`element`** is empty and yours. Kiroshi gives it the margins and the divider of its place, so add none of your own. When you leave it empty, or empty it with `element.replaceChildren()`, margins and divider go too.
- **`scope`** says where you are: the `thread` with its `environmentId` and `threadId`, the `project` or `null`, and `isServerThread`, which is `false` until a new thread has its first message. A `message-action` has the `message` with `messageId`, `role` and `text`, and a page has its `location`.
- **`signal`** aborts when the view ends. Pass it to calls and listeners.
- **`host`** has the [parts](#use-the-ready-made-parts) and [what you can do in T3 Code](#act-in-t3-code).

When the scope changes, such as with another thread, Kiroshi mounts your view again. To keep it, return `{ update(scope) {} }` and draw what changed. **Always do that in the side panel,** where the scope also changes when somebody looks at another tab: what a person has typed would be gone. You can also return `focus()` and `dispose()`.

## Use the ready-made parts

`host.parts` makes elements that you mount where you like, and that follow T3 Code's theme.

![A budget in the thread details below T3 Code's own rows, closed on the left and pressed on the right](assets/details-widget.png)

```js
element.append(host.parts.row({ icon, label: "Storefront", value: "18 of 30%", details: more }));
```

| Option of `row` | What it does |
| --- | --- |
| `icon`, `label`, `value` | An SVG, the text, and a smaller text at the end. Long text is cut and has the whole as its tooltip |
| `title` | The tooltip, when the label needs more words |
| `action` | An `iconButton` in place of the value. Pressing it does not press the row |
| `details` | An element that a press shows below the row. The arrow turns by itself |
| `activate` | What a press does. With `menu: true` the arrow says that a menu opens |
| `href` | Makes the row a link, with an `http` or `https` address |
| `tone` | `"warning"` or `"error"` colors it |

- **`iconButton(title, icon, run)`** is an action. Its title is the tooltip and what a screen reader says.
- **`menu(anchor, items)`** opens a menu at an element. An item has a `title` and `run()`, or one more level of `items`. `checked` marks the current choice.
- **`popup(anchor, element)`** does the same with your own content. Both return a function that closes them.
- **`textField({ label, hint, value })`** returns `{ element, input, setError }`. Mount `element`, and use `input` as any input.
- **`button({ label, activate, weight })`** is a button with words, for forms. Without `activate` it submits its form. `weight` is `"main"` for the one action, `"quiet"` for the way back.

![A form with an address that is not complete and says so, a name, Cancel and Save](assets/plugin-form.png)

Say what is wrong at its field with `setError("An address starts with https://.")`, and take it away with `setError("")`. There is no part for a whole form or a dialog: lay the parts out with your own CSS. What you draw yourself can use T3 Code's colors, such as `var(--foreground)`, `var(--muted-foreground)` and `var(--accent)`.

### Icons

An icon is an SVG as text, with its `xmlns` and `viewBox`, up to 8 KB. Beside T3 Code's icons, Kiroshi draws only its shape, in one color. Use a 24 by 24 grid with lines 2 wide. T3 Code's own icons are from [Lucide](https://lucide.dev), and its other icons fit beside them. Your plugin's own icon, `kiroshi.icon` in `package.json`, keeps its colors and stands in the lists of plugins. A surface without an `icon` gets its shape too.

## Show changes at once

Several people and agents can change the same data. `host.onDataChange` tells a view to read again:

```js
host.onDataChange({ owner: "thread", thread: scope.thread }, read);
```

| First argument | When it runs |
| --- | --- |
| `{ owner: "thread", thread }` | That thread's data was written |
| `{ owner: "thread" }` | Any thread's data was written |
| `{ owner: "team" }` | The team's data was written, also a shared entry |
| `{ owner: "person" }` | The person's own data was written |

The listener gets no data, and runs for your own writes too. It also runs after the window was offline. Answers can arrive in another order than you asked, so drop one that is not the latest, as [your first plugin](first-plugin.md#3-show-them) does. All open windows read at the same moment: name the operation in [`sharedReads`](author-plugins.md#answer-many-windows-at-once), so that it runs once for all of them.

## Act in T3 Code

| Call | What it does |
| --- | --- |
| `host.callOperation(name, { target, input, thread, signal })` | Runs an operation of your backend and resolves to `{ result }`. `target` is `{ kind: "controller" }`, or `{ kind: "server", environmentId }` for a server |
| `host.activeTargets()`, `host.onActiveTargetsChange(listener)` | Where your backend runs for this person |
| `host.getSettings()`, `host.onSettingsChange(listener)` | Your plugin's settings, under `effective`. `null` until they are loaded |
| `host.openSettings()` | Opens your plugin's page in Settings |
| `host.openPanelTab(id, { thread })` | Opens your surface in the side panel |
| `host.openPage(id)`, `host.openThread(thread)` | Opens your page, or a thread |
| `host.openLink(url)` | Opens an address where the person's T3 Code opens links |
| `host.openFile(path, { thread, line })` | Opens a file of the thread's workspace |
| `host.insertComposerText(text, { thread })` | Puts text at the cursor of the message box. It never sends |
| `host.readComposerText({ thread })` | Reads the unsent text, as `{ ok: true, text }` |
| `host.startThread(project, { prompt })` | Opens a draft of a new thread with your prompt, for the person to send |
| `host.notify({ type, title, description })` | Shows a notification: `info`, `success`, `warning` or `error` |
| `host.reportError(message)` | Gives up on the view and shows the message, as [Look at it](#look-at-it) describes |

Open, insert, start and notify only for something that the person just did. `insertComposerText` and `readComposerText` answer `{ ok: false, reason }` when there is no message box in reach, such as on your sidebar page, or when it shows another thread. Pass `thread` when you waited for something first, so that text does not land in a thread that the person has opened since.

A call that fails throws an error with a `code`, a `message` and often a `reason`. The [runtime error reference](runtime-errors.md) lists them. `unavailable` and `interrupted` can pass by themselves, so offer to try again. The words of the message are for whoever looks into it, so say in your own what failed.

## The side panel

```js
{ point: "right-panel-tab", id: "list", title: "Decisions", icon, letter: "K", mount }
```

![The list of surfaces has Decisions and Bookmarks after T3 Code's own, with the letter K beside Bookmarks](assets/panel-surfaces.png)

Your surface is listed after T3 Code's own. `letter` is optional and asks for a key that opens the surface from that list. T3 Code keeps A, B, D, F, L, M, P, S and T, and the first plugin that asks gets each other one. `scope.visible` is `false` while another tab is in front.

A `row` has the margins and the text size of T3 Code's lists. Give anything else that you draw, such as a heading, a form or "Nothing here yet", 8 pixels at each side, and text the size of a row with `font-size: 0.875rem`. When a list is long, keep it here and show in the thread details only what somebody pinned.

## A page in the sidebar

```js
{ point: "sidebar-page", id: "plan", title: "Releases", icon, mount({ element }) { element.append("What goes out when"); } }
```

`title` is the tooltip of the icon and the heading of the page. When there are more pages than fit, the last ones move into a menu.

**A dot on the icon earns its place when the person can do something on the page.** Add `observeDot` beside `mount`. It runs while nobody has the page open:

```js
observeDot({ setDot, callOperation, onDataChange, signal }) {
  const read = async () => {
    /** @type {{ result: { count: number } }} */
    const { result } = await callOperation("example.releases/v1/waiting", { target: { kind: "controller" }, input: {}, signal });
    setDot(result.count > 0, `${result.count} releases wait for you`);
  };
  onDataChange({ owner: "team" }, () => void read().catch(() => {}));
  return read();
}
```

The words join the title in the tooltip. Take the dot away with `setDot(false)` as soon as the work is done. Opening the page does not.

![A blue dot on a plugin's icon, the last in the row after T3 Code's own](assets/sidebar-dot.png)

## A value for each thread

A `thread-field` lets people filter and group the thread list, and can show its value on each row:

```js
{
  point: "thread-field",
  id: "release",
  title: "Release",
  icon,
  singular: "release",
  plural: "releases",
  valueType: "choice",
  choices: [{ value: "none", label: "Unplanned" }],
  capabilities: ["display", "group", "filter"],
  observe({ threads, sink, signal, callOperation }) {
    const show = async (listed) => {
      /** @type {{ result: { releases: { value: string, label: string }[], byThread: Record<string, string> } }} */
      const { result } = await callOperation("example.releases/v1/plan", { target: { kind: "controller" }, input: {}, signal });
      sink.setChoices([...result.releases, { value: "none", label: "Unplanned" }]);
      sink.set(listed.map((thread) => ({ thread, value: result.byThread[thread.threadId] ?? "none" })));
    };
    void show(threads);
    return { update: (listed) => void show(listed) };
  },
}
```

- **`singular` and `plural`** stand in phrases such as "All releases" and "Show the release on each thread".
- **`valueType`** is `choice`, `text`, `number` or `boolean`. A number has no filter.
- **`setChoices` takes the whole list.** Add a choice before you give it to a thread. A choice that is missing is gone, with a person's filter on it.
- **`update` gets the threads that are listed now,** which can be many more while the person filters.
- **A row has room for one field.** The first one that can `display` shows until the person chooses another, so leave `display` out when your value is only for filters.
- When reading fails, call `sink.fail(message)`.

## In the message box and in comments

A `composer-button` and a `cite-button` have an `icon`, and their `mount` fills a popup each time it opens:

```js
{
  point: "composer-button",
  id: "checklist",
  title: "Release checklist",
  icon,
  mount({ element, scope, host }) {
    const insert = host.parts.button({ label: "Insert the checklist", activate() {
      if (host.insertComposerText("- [ ] Tests\n- [ ] Notes\n", { thread: scope.thread }).ok) host.close();
    } });
    element.append(insert);
    return { focus: () => insert.focus() };
  },
}
```

![The popup of Quick Prompts above the message box: a search field, three prompts of which one is selected and shows its text, and two icons at the edge](assets/composer-popup.png)

`host.close()` closes the popup. A list to pick from works best with a search field, titles alone, and the text only of the entry in use. Return `focus` to put the cursor into your search field. In a comment, the two calls for text are about the comment. When space is short, the last buttons move into a menu.

## In the conversation

- **`message-action`:** look at `scope.message.role`, `"user"` or `"assistant"`, and at its `text`. Leave the element empty when there is nothing to do, and look again in `update`, because an answer grows while it is written. Use `iconButton` for the action.
- **`composer-below`** needs a `side`, `"left"` or `"right"`.
- **`thread-menu` and `group-menu`** have `items` in place of `mount`:

  ```js
  {
    point: "thread-menu",
    id: "menu",
    title: "Thread menu",
    items: ({ scope, host }) => scope.isServerThread ? [{ title: "Decisions", run: () => host.openPanelTab("list", { thread: scope.thread }) }] : [],
  }
  ```

  Kiroshi asks for the entries when the menu opens and does not wait, so answer from what you know already. A group's scope has the `groupId` and its `threads`.

## In the popup of a thread

When the pointer rests on a thread in the sidebar, T3 Code shows a popup with its project, branch and model. A `thread-hover-widget` adds lines below them:

```js
{
  point: "thread-hover-widget",
  id: "hover",
  title: "Budget",
  async mount({ element, scope, signal, host }) {
    const budgets = cacheOf(host);
    const { threadId } = scope.thread;
    if (!budgets.has(threadId)) {
      await host.afterRest();
      /** @type {{ result: { budget?: { name: string, used: string } } }} */
      const { result } = await host.callOperation("example.budget/v1/read", { target: { kind: "controller" }, thread: scope.thread, input: {}, signal });
      budgets.set(threadId, result.budget);
    }
    const budget = budgets.get(threadId);
    if (budget) element.append(host.parts.hoverRow({ icon, label: budget.name, value: budget.used }));
  },
}
```

- **Draw what you know before the first `await`.** It is then there when the popup opens, and nothing moves. `cacheOf` is from [Keep what you know apart for each person](#keep-what-you-know-apart-for-each-person). Drop an entry of your cache when `host.onDataChange` says that the thread's data changed, in a place that is always open, such as a `thread-field`.
- **`await host.afterRest()` before you ask your backend.** It goes on once the pointer has been on the thread for 150 milliseconds, and ends `mount` when the pointer leaves first. Somebody who moves over twenty threads then causes one call, not twenty. Do not catch what it throws.
- **Show nothing while you wait,** and nothing when there is nothing to say. Kiroshi draws the line above your row only when there is one.
- **Nothing to press.** The popup goes when the pointer does, and touch does not open it. Show the same in the [thread details](#draw-in-a-place), with what a person can do about it.

`hoverRow` takes an `icon`, a `label`, a `value` and a `tone`, `"warning"` or `"error"`. It looks like the lines above it.

## In the menu of a link

A `link-menu` has `items`, as the menu of a thread does. Its entries stand after T3 Code's own when somebody right-clicks a link:

```js
{
  point: "link-menu",
  id: "link",
  title: "Link menu",
  items({ scope: { link, thread }, host }) {
    if (link.kind !== "web" || !thread) return [];
    return [{
      title: "Add bookmark",
      async run() {
        await host.callOperation("example.bookmarks/v1/add", { target: { kind: "controller" }, thread, input: { url: link.url, title: link.text } });
        host.notify({ type: "success", title: "Bookmark added" });
      },
    }];
  },
}
```

| `link.kind` | Which links | What `link` has |
| --- | --- | --- |
| `"web"` | `http` and `https` addresses, also those of pull requests and issues, and the links that plugins draw with a `row` | `url`, `text` |
| `"file"` | Files of the thread's workspace, never one outside it | `path`, `line` and `column` when the link names them, `text` |

- **Look at `link.kind` first,** and return `[]` for a link that you do nothing with. The menu is then T3 Code's own.
- **`thread` and `project` are `null`** for a link outside a conversation, such as on a plugin's page or in the list of pull requests.
- **Answer at once.** Kiroshi does not wait for a promise. What takes time belongs into `run`.
- **`text`** is what the link shows, which can be empty for a picture. Entries have no icons here.

## Keep what you know apart for each person

Your module stays loaded when somebody else signs in on the same computer. When you keep data outside a view, keep it by `host.signInSignal`, which is another object for each sign-in:

```js
const known = new WeakMap();
const cacheOf = (host) => known.get(host.signInSignal) ?? known.set(host.signInSignal, new Map()).get(host.signInSignal);
```

## Look at it

Open your plugin beside T3 Code's own rows, in dark and in light, with nothing to show, with a long name, in a narrow window and with a failure. Turn it off and on in Settings. Use every part with the keyboard alone.

When a view throws, calls `reportError` or takes longer than 10 seconds to mount, Kiroshi says so with a way to try again: in place of a tab, a page or a popup that the person opened, and otherwise on your plugin's page in **Settings → Plugins**, with nothing left where the view was. So draw a failure that the person should see yourself, such as a row with `tone: "error"`. The console has the reason. In Desktop, open it with **View → Toggle Developer Tools**.
