// Shared by the Controller and T3 Code Settings. The derivation copies this module unchanged.
const LIST = new Intl.ListFormat("en-GB");

// Describe the host operations a package can declare, including those without a person.
const ACCESS = {
  "agent.tools": "Gives agents tools",
  "account.read": "See the email address that a person signs in with, when they use the plugin",
  "config.read": "Read this plugin's team, personal and owner-only settings",
  "state.read": "Read data for threads, the team or each person",
  "state.write": "Keep data for threads, the team or each person",
  "shared.list": "List data shared by everyone who uses this plugin",
  "shared.read": "Read data shared by everyone who uses this plugin and see who last changed it",
  "shared.write": "Add, change and delete data shared by everyone who uses this plugin",
  "shared.delete": "Delete data shared by everyone who uses this plugin",
  "secret.read": "Read secrets this plugin saved for a person",
  "secret.write": "Save and delete secrets for a person",
  "secret.delete": "Delete secrets this plugin saved for a person",
  "thread.read": "Read the thread it runs in",
  "thread.command": "Run commands in the thread it runs in",
  "message.check": "See which thread and model a message goes to and hold it back before sending, without seeing its text",
  "connection.call": "Call a service that you name",
  "plugin.invoke": "Run another plugin",
  "setup.changed": "Ask Kiroshi to check again whether setup is complete",
};

export function accessText(access, pluginId, connections = []) {
  if (access === "connection.call" || access.startsWith("connection.call:")) {
    const target = access.split(":")[1];
    const titles = connections.filter(({ name }) => !target || name === target || `${pluginId}.${name}` === target).map(({ title }) => title.trim()).filter(Boolean);
    return titles.length ? `Call ${LIST.format(titles)}` : ACCESS["connection.call"];
  }
  if (access === `plugin.invoke:${pluginId}`) return "Run another part of this plugin";
  if (access === "plugin.invoke") return "Run any available plugin";
  const [name, ...scope] = access.split(":");
  return `${ACCESS[name] ?? `The publisher lists “${name}”, which Kiroshi does not recognize`}${scope.length > 0 ? ` (${scope.join(":")})` : ""}`;
}

/** Keep the capabilities an owner decides on, combining reads and writes of the same data. */
export function useLines({ uses, pluginId, connections }) {
  const lines = new Set();
  for (const name of uses) {
    if (name === "config.read") continue;
    if (name === "state.read" && uses.includes("state.write")) continue;
    if (["shared.read", "shared.delete"].includes(name) && uses.includes("shared.write")) continue;
    if (["secret.read", "secret.delete"].includes(name) && uses.includes("secret.write")) continue;
    if (name === "shared.write" && uses.includes("shared.read")) lines.add("Read, change and delete data shared by everyone who uses this plugin");
    else if (name === "secret.write" && uses.includes("secret.read")) lines.add("Read, save and delete secrets for each person");
    else lines.add(accessText(name, pluginId, connections));
  }
  return [...lines];
}
