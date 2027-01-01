---
title: Give agents your plugin's tools
product: kiroshi
order: 13
---

# Give agents your plugin's tools

A plugin can give tools to the coding agents in the threads of a T3 Code server. A tool works for the thread it is called in: it can read and write that thread's data and the team's, and has no person. An owner adds the plugin, and every agent on the server has the tools. Nobody sets up or approves anything more.

## Offer a tool

List `agent.tools` in `uses`, beside what the tools need, and export `tools` from a JavaScript backend with `backendContract` `"1.6"`. A backend that has only tools declares `"operations": []`.

```js
export const tools = [
  {
    name: "set-date",
    description: "Set the day on which this thread's work ships.",
    inputSchema: {
      type: "object",
      required: ["date"],
      properties: { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Such as 2027-01-15." } },
    },
    async run({ date }, { kiroshi, fail }) {
      const { value: freeze } = await kiroshi("state.read", { owner: "team", key: "freeze" });
      if (freeze?.includes(date)) fail(`Nothing ships on ${date}. Choose another day.`);
      // The newest date counts, whatever was there. To change what was there, pass `expectedRevision`.
      await kiroshi("state.write", { owner: "thread", key: "date", value: date });
      return `This thread ships on ${date}.`;
    },
  },
];
```

- **Name:** the agent sees the last part of your plugin's ID, an underscore and the tool's name. In the plugin `acme.releases`, this is `releases_set-date`. When two plugins share the last part, both have their whole ID, as in `acme_releases_set-date`. A name has lowercase letters, digits and single hyphens, up to 48 characters.
- **Description:** the agent chooses by it. Say what the tool does for the thread and when to use it.
- **`inputSchema`:** Kiroshi checks the arguments before your code runs, and tells the agent what to correct. Put every rule there that you can.
- **`kiroshi(operation, input)`** does what a backend can ask Kiroshi for, such as [`state.write` or `shared.list`](author-plugins.md#keep-data), and resolves to the result. Only a person's data is out of reach. When Kiroshi refuses, it throws an error with a `code`.
- **`fail(message)`** ends the call, and the agent reads your words. With any other error, it reads only that the plugin failed.
- **What you return** is the answer, as text or JSON. Say what is true now, so that the agent does not have to ask again.

`run` also gets `thread`, as `{ environmentId, threadId }`, for a service of yours that has to know it. Kiroshi's own operations know the thread already.

When a tool's description depends on a setting, export a function in place of the list. It gets the team's `settings`, can be `async` and has five seconds:

```js
export const tools = ({ settings }) => [{ name: "set-date", description: `Set the day on which this ships. ${settings.rule ?? ""}`, inputSchema, run }];
```

People see at once what a tool writes, when your frontend [listens for changes](plugin-interface.md#show-changes-at-once).

## Try it

[Add your plugin](first-plugin.md#4-try-it) and let it run on a server. Then ask an agent in a thread of that server for something that the tool does. An agent reads the list of tools when a turn starts, so send it another message after you change one. If this is the first plugin with tools on the server, start a new thread for Codex: a Codex thread from before does not get them.

In T3 Code, **Settings → Tools** has one entry, `kiroshi`, for the tools of all plugins. The server's Agent keeps it. When it is missing, no plugin on this server has tools, or the Agent lacks [local access](manage-agents.md#let-plugins-work-without-a-person).
