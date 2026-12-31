---
title: Use plugin tools in a thread
product: kiroshi
order: 4
---

# Use plugin tools in a thread

When a plugin runs on a T3 Code server and offers tools, the coding agents in its threads can use them. A tool belongs to the calling thread. It uses the team's settings and has no person's account, credentials or personal settings. Turning a plugin off for yourself leaves its tools available to threads.

For example, a plugin named `example.links` that exports `save` gives the thread a tool named `links_save`. A coding agent may show the server name `kiroshi` with it. When two plugins share the last part of their names, the tools use the full plugin names, such as `example_links_save` and `other_links_save`.

## On the server

Run the Kiroshi Agent as the T3 Code service account with the same T3 Code data directory (`T3CODE_HOME`) and the `t3` command on its path. T3 Code must be able to run the Agent's command and reach its local socket. If the two services share only a network, people's existing pairings still work, but tools and thread work without a person need that local access.

The Agent maintains one entry named `kiroshi` in T3 Code's **Settings → Tools**. Leave that name free. If you switch the entry off, it stays off across updates. The entry stays through restarts and updates. The Agent removes it when the last plugin offering tools stops there or the Controller revokes the connected Agent. There is no setup per tool, provider or thread. T3 Code's own approval settings for a supervised thread still apply.

After an update, a coding agent that remembers a tool list may need another turn to refresh it. A stopped tool cannot run from an old list. If the Agent or Controller disconnects during a call, check what the plugin saved before asking again. Kiroshi does not replay the call.

## Offer a tool

In a JavaScript backend with contract `1.6`, put `agent.tools` in `kiroshi.uses` alongside any host operations the tools need. A backend with only tools can declare `operations: []`. Export an array named `tools` or a function that takes `{ settings }` and returns that array, optionally as a promise. The Agent gives each plugin five seconds to list its tools. Other plugins can answer in the meantime. If yours times out, its tools stay unavailable until the Agent checks again on a connection or assignment change.

```js
export const tools = [{
  name: "save",
  description: "Save a link for this thread",
  inputSchema: {
    type: "object",
    properties: { url: { type: "string" } },
    required: ["url"],
  },
  async run({ url }, { kiroshi }) {
    await kiroshi("state.write", { owner: "thread", key: "link", value: url });
    return "Saved";
  },
}];
```

Return the text or JSON value you want the coding agent to read. Finishing without a return value succeeds and sends `null`.

Kiroshi checks the arguments against `inputSchema` before it runs your tool. When they are wrong, the agent reads what to correct, such as ``Wrong arguments: `url` is missing.``, and your code does not run. So put every rule you can in the schema.

For everything else, say what is wrong in your own words with `fail`. It ends the call, and the agent reads the message:

```js
async run({ url }, { kiroshi, fail }) {
  const saved = await kiroshi("state.read", { owner: "thread", key: "link" });
  if (saved.value === url) fail("That link is saved already.");
  await kiroshi("state.write", { owner: "thread", key: "link", value: url });
  return "Saved";
}
```

If the tool throws any other error, the agent sees a general failure message without the details.

The first example uses `["agent.tools", "state.write"]`, and the one with `fail` also `state.read`. The second argument to `run` also supplies `thread` and `server`. Use those values wherever you need the identity of the caller. A tool name starts with a lowercase letter and uses lowercase letters and digits with single hyphens between words. Keep it within 48 characters and the full name within 64.
