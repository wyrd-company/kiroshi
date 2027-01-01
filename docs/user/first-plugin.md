---
title: Write your first plugin
product: kiroshi
order: 9
---

# Write your first plugin

In this tutorial, we build **Decisions**. It keeps what was decided in a thread, for everyone who works in it. The latest decision is a row in the thread details, the whole list is in the side panel, and coding agents add to it with a tool.

![A thread with its latest decision as a row in the thread details, and all its decisions in the side panel above a field to add one](assets/first-plugin.png)

You need a Kiroshi with sign-in where you are a service owner, and a T3 Code server whose Agent [reaches it locally](manage-agents.md#let-plugins-work-without-a-person). [Get started](getting-started.md) sets up both on one computer.

## 1. Say what the plugin is

We make a folder named `decisions` on the computer that runs the Controller, with this `package.json`:

```json
{
  "name": "@example/kiroshi-decisions",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.decisions",
    "hostApi": "^1.0.0",
    "uses": ["state.read", "state.write", "agent.tools"],
    "configuration": {
      "title": "Decisions",
      "description": "Keeps what was decided in a thread, for everyone in it.",
      "settings": {}
    },
    "frontend": { "module": "frontend.mjs" },
    "backend": {
      "runtime": "javascript",
      "module": "backend.mjs",
      "backendContract": "1.6",
      "operations": [
        {
          "name": "example.decisions/v1/list",
          "input": { "type": "object" },
          "result": { "type": "object", "required": ["decisions"] },
          "access": ["state.read"],
          "thread": "required"
        },
        {
          "name": "example.decisions/v1/add",
          "input": { "type": "object", "required": ["text"], "properties": { "text": { "type": "string", "minLength": 1, "maxLength": 300 } } },
          "result": { "type": "object", "required": ["decisions"] },
          "access": ["state.read", "state.write"],
          "thread": "required"
        }
      ],
      "sharedReads": ["example.decisions/v1/list"]
    }
  }
}
```

`uses` is what a service owner reads before they add the plugin. The two operations are what our frontend can ask the backend to do in a thread.

## 2. Keep the decisions

The backend keeps the list as data of the thread. We save it as `backend.mjs` beside `package.json`:

```js
// backend.mjs
const DECISIONS = { owner: "thread", key: "decisions" };

// Each `yield` asks Kiroshi for something and gets its answer.
function* list() {
  const { value } = yield ["state.read", DECISIONS];
  return { decisions: value ?? [] };
}

function* add({ text }) {
  let known = yield ["state.read", DECISIONS];
  for (;;) {
    const decisions = [...(known.value ?? []), text];
    const saved = yield ["state.write", { ...DECISIONS, value: decisions, expectedRevision: known.revision }];
    if (saved.written) return { decisions };
    // Somebody else wrote in between. Add ours to theirs.
    known = saved.current;
  }
}

// What the frontend calls.
const operations = { "example.decisions/v1/list": list, "example.decisions/v1/add": add };
let steps;
const answer = ({ done, value }) => (done ? [0, value] : [1, { operation: value[0], input: value[1] }]);

export function invoke({ operation, input }) {
  steps = operations[operation](input);
  return answer(steps.next());
}

export function resume({ result, error }) {
  if (error) return [2, { code: "example.decisions/not-reached", message: "The decisions could not be reached. Try again." }];
  return answer(steps.next(result));
}

// What coding agents call.
export const tools = [
  {
    name: "add",
    description: "Record a decision that was made in this thread, so that everyone in it finds it.",
    inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string", minLength: 1, maxLength: 300 } } },
    async run(input, { kiroshi }) {
      const steps = add(input);
      let step = steps.next();
      while (!step.done) step = steps.next(await kiroshi(...step.value));
      return "Recorded.";
    },
  },
];
```

People and agents write in a thread at the same time. `expectedRevision` makes sure that nobody's decision is lost.

## 3. Show them

We save the frontend as `frontend.mjs`. Kiroshi loads this one file into T3 Code, so it imports nothing:

```js
// frontend.mjs
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M5 8h14M5 8l-3 7h6zM19 8l-3 7h6zM8 21h8"/></svg>';

async function call({ host, scope, signal }, name, input = {}) {
  const { result } = await host.callOperation(`example.decisions/v1/${name}`, { target: { kind: "controller" }, thread: scope.thread, input, signal });
  return result.decisions;
}

/** Draws the thread's decisions now, and again whenever anybody adds one. */
function show(context, draw) {
  const { host, scope, signal } = context;
  let latest = 0;
  const read = async () => {
    const asked = ++latest;
    try {
      const decisions = await call(context, "list");
      if (asked === latest) draw(decisions);
    } catch (error) {
      if (!signal.aborted) host.reportError(error.message);
    }
  };
  host.onDataChange({ owner: "thread", thread: scope.thread }, read);
  void read();
}

export default {
  pluginId: "example.decisions",
  contractVersion: "1.4",
  contributions: [
    {
      point: "thread-details-widget",
      id: "latest",
      title: "Latest decision",
      mount(context) {
        const { element, host, scope } = context;
        const open = () => host.openPanelTab("list", { thread: scope.thread });
        show(context, (decisions) => {
          element.replaceChildren(...decisions.slice(-1).map((label) => host.parts.row({ icon, label, activate: open })));
        });
      },
    },
    {
      point: "right-panel-tab",
      id: "list",
      title: "Decisions",
      icon,
      mount(context) {
        const { element, host } = context;
        const list = document.createElement("div");
        const form = document.createElement("form");
        const field = host.parts.textField({ label: "New decision" });
        field.input.maxLength = 300;
        form.style = "display: grid; gap: 10px; padding: 8px";
        const button = host.parts.button({ label: "Add", weight: "main" });
        button.style.justifySelf = "end";
        form.append(field.element, button);
        form.onsubmit = async (event) => {
          event.preventDefault();
          const text = field.input.value.trim();
          if (text === "") return field.setError("Write what was decided.");
          try {
            await call(context, "add", { text });
            field.input.value = "";
            field.setError("");
          } catch (error) {
            field.setError(error.message);
          }
        };
        element.append(list, form);
        show(context, (decisions) => list.replaceChildren(...decisions.map((label) => host.parts.row({ label }))));
        // Without `update`, Kiroshi would mount the surface again when somebody looks at another tab, and lose what was typed.
        return { update() {} };
      },
    },
  ],
};
```

A thread without decisions has no row at all, because an empty one would tell nobody anything.

## 4. Try it

1. Open `/controller` at your Controller's address, and choose **Add plugin**, then **Add from a folder or registry**.
2. Enter the full path of the folder `decisions` and choose **Review package**. **What it uses** says in words what we wrote in `uses`.
3. Under **Who uses it**, choose **On by default**. Keep **Everywhere it can run**, and choose **Add Decisions**.
4. The page of **Decisions** opens. Under **Where it runs**, the Controller and your server say **Running**.
5. In T3 Code, open a thread, open the right panel and choose **Decisions**. Write a decision and choose **Add**. It appears above the field, and as a row in the thread details.
6. Send the agent in that thread: "Record that we ship on Friday." It uses the tool `decisions_add`, and the list changes while you watch. Everyone else who has the thread open sees it too.

When something fails, [Kiroshi's log says why](author-plugins.md#find-out-why-it-fails). When the agent does not find the tool, start a new thread or [restart its agent](use-plugins.md#use-new-tools-in-a-thread-that-is-already-running). When that does not help, the server's Agent lacks [local access](manage-agents.md#let-plugins-work-without-a-person).

## 5. Change it

After a change to a file, we go to the page of **Decisions** on the Controller and choose **Versions**, then **Install from a folder or registry**. Kiroshi knows the folder. We choose **Review package** and then **Install again**. A few seconds later, open windows of T3 Code show the change.

The page then says `1.0.0+2`: the second time that this version was installed from the folder. We raise `version` in `package.json` only when we publish.

## What we built

A plugin that belongs to a thread: people and agents write the same list, and everyone sees each change at once. From here:

- [Show a plugin in T3 Code](plugin-interface.md) has every place, the ready-made parts and what makes them look right.
- [Write a plugin's backend](author-plugins.md) has data for the team or a person, other services, triggers and publishing.
- [Give agents your plugin's tools](agent-tools.md) and [Add settings to a plugin](plugin-settings.md) go deeper into each.
