// What the plugin pages say, in the words of the people who read them. A policy, a binding, a pin, a layer
// and a revision are words for **Advanced**.
const NPM = "https://registry.npmjs.org";
const LIST = new Intl.ListFormat("en-GB");
const NUMBER = new Intl.NumberFormat("en");
const AGO = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export const listed = (names) => LIST.format(names);
export const counted = (count, one, many) => `${NUMBER.format(count)} ${count === 1 ? one : many}`;
const each = (names, one, many) => (names.length === 1 ? one : many);

/** How long ago a time was, in its largest unit. */
export function ago(time, now = Date.now()) {
  const days = Math.round((Date.parse(time) - now) / 86_400_000);
  if (days > -14) return AGO.format(Math.min(days, 0), "day");
  if (days > -60) return AGO.format(Math.round(days / 7), "week");
  if (days > -730) return AGO.format(Math.round(days / 30), "month");
  return AGO.format(Math.round(days / 365), "year");
}

/** What a plugin is called: a listed one and an installed one say it in different places. */
export const nameOf = (plugin) => plugin.title ?? plugin.configuration?.title ?? plugin.pluginId;
export const descriptionOf = (plugin) => plugin.description ?? plugin.configuration?.description;

/** Who stands behind a package: its scope, or the maintainers that npm names. */
export function publisherOf({ packageName, owner }) {
  if (packageName.startsWith("@")) return packageName.slice(1, packageName.indexOf("/"));
  return owner?.kind === "maintainers" ? listed(owner.names) : undefined;
}

/** The GitHub organization that a source is, or undefined for npm. */
export const organizationOf = (source) => (source.startsWith("github:") ? source.slice("github:".length) : undefined);
/** What people call the site that a source is on. */
export const siteOf = (source) => (organizationOf(source) === undefined ? "npm" : "GitHub");

/** The source that lists an installed package, or undefined for one from a folder or another registry. */
export function sourceOf({ kind, organization, registryUrl }) {
  if (kind === "github-organization") return `github:${organization}`;
  return kind === "public-registry" && new URL(registryUrl).origin === NPM ? "npm" : undefined;
}

/** Where an installed package came from. */
export function sourceName(source) {
  if (source.kind === "local") return "A folder on the server";
  if (source.kind === "github-organization") return "GitHub";
  const { origin, host } = new URL(source.registryUrl);
  return origin === NPM ? "npm" : host;
}

// Describe the host operations a package can declare, including those without a person.
const ACCESS = {
  "agent.tools": "Gives agents tools",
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
    return titles.length ? `Call ${listed(titles)}` : ACCESS["connection.call"];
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

export const targetKey = (target) => (target.kind === "controller" ? "controller" : target.agentId);
export const placeName = (target) => (target.kind === "controller" ? "Kiroshi Controller" : (target.label ?? target.agentId));
export const placeKind = (target) => (target.kind === "controller" ? "The service itself" : "T3 Code server");

/** What a target lacks to run a plugin. */
export function lacks(requirement) {
  if (requirement === undefined) return "It has not told Kiroshi yet what it can run";
  const { kind, required, actual } = requirement;
  if (kind === "node") return `The plugin needs Node.js ${required}${actual ? `, and this place has ${actual}` : ""}`;
  if (kind === "os" || kind === "cpu") return `The plugin does not run on ${actual ?? "this system"}`;
  if (kind === "capability") return "It only works beside a T3 Code server";
  return "The plugin needs another version of Kiroshi than this place has";
}

/** What an owner can do so that a place can run a plugin, or undefined when nothing helps. */
export function remedy(target, requirement) {
  const what = { node: "Node.js", "host-api": "Kiroshi", "backend-contract": "Kiroshi" }[requirement?.kind];
  return what && `Update ${what} on ${placeName(target)}`;
}

/** Why an owner cannot choose a place, or undefined when they can. */
export function whyNot({ target, state, requirement }) {
  if (state === "available") return undefined;
  if (state === "incompatible") return lacks(requirement);
  return target.kind === "controller" ? "It only works beside a T3 Code server" : "It runs in Kiroshi itself, not on servers";
}

/** How a plugin does in one place, what that means, and what the start page says of several places like it. */
const STATES = {
  active: { tone: "success", label: "Running" },
  reconciling: { tone: "neutral", label: "Installing" },
  exposure_unconfirmed: { tone: "warning", label: "Waiting for you", detail: "It starts here once you allow what its code can read." },
  agent_disconnected: { tone: "warning", label: "Offline", detail: "It catches up by itself when it is back.", sum: (names) => `${listed(names)} ${each(names, "is", "are")} offline` },
  agent_pending: { tone: "warning", label: "Waiting for approval", detail: "This server asked to join and nobody approved it yet.", sum: (names) => `${listed(names)} ${each(names, "waits", "wait")} for approval` },
  server_unavailable: { tone: "warning", label: "T3 Code does not answer", detail: "Kiroshi runs there, and cannot reach the T3 Code server beside it.", sum: (names) => `T3 Code does not answer on ${listed(names)}` },
  server_unconfirmed: { tone: "warning", label: "Not paired yet", detail: "It connects by itself when somebody who uses the plugin opens T3 Code with this server.", sum: (names) => `${listed(names)} ${each(names, "is", "are")} not paired yet` },
  server_changed: { tone: "warning", label: "Another server answers", detail: "The T3 Code server there is not the one you approved.", sum: (names) => `Another T3 Code server answers on ${listed(names)}` },
  incompatible: { tone: "warning", label: "Cannot run here", sum: (names) => `${listed(names)} cannot run it` },
};

export function placeState({ target, status, reason }, requirement) {
  const { tone, label, detail } = STATES[status === "active" ? "active" : reason];
  const why = () => [lacks(requirement), remedy(target, requirement)].filter(Boolean).map((words) => `${words}.`).join(" ");
  return { tone, label, detail: reason === "incompatible" ? why() : detail };
}

/** Why Kiroshi does not know what is left to do on a place. The last one is for the Agent of an earlier Kiroshi. */
const NOT_KNOWN = {
  not_checked: "Kiroshi has not checked yet what is left to do here.",
  failed: "Kiroshi cannot tell what is left to do here. The plugin's check failed.",
  timeout: "Kiroshi cannot tell what is left to do here. The plugin's check gave no answer in 10 seconds.",
  invalid_answer: "Kiroshi cannot tell what is left to do here. It does not understand the answer of the plugin's check.",
  agent_protocol: "Kiroshi cannot tell what is left to do here. The Kiroshi on this server is too old for it. Update it there.",
};

/** What is left to do for a plugin on a place where it runs, from what its check found. */
export function checkState(result) {
  if (result.state === "action-needed") return { tone: "warning", label: "One step left", detail: result.title };
  if (result.state === "ready") return { ...STATES.active, detail: "Nothing is left to do here." };
  return { tone: result.reason === "not_checked" ? "neutral" : "warning", label: "Running, not checked", detail: NOT_KNOWN[result.reason] };
}

/** Whether a plugin works, in a few words for the list of plugins. */
export function pluginState({ trust, assignedTargets, checks = [] }) {
  if (trust.revokedAt) return { tone: "error", label: "Stopped", detail: "An owner no longer trusts this version" };
  if (assignedTargets.length === 0) return { tone: "warning", label: "Runs nowhere", detail: "Choose where it runs" };
  const by = (reason) => assignedTargets.filter((place) => place.reason === reason).map(({ target }) => placeName(target));
  const waiting = by("exposure_unconfirmed");
  if (waiting.length > 0) return { tone: "warning", label: "Waiting for you", detail: `On ${listed(waiting)}` };
  if (by("reconciling").length > 0) return { tone: "neutral", label: "Installing" };
  const down = Object.entries(STATES).flatMap(([reason, { sum }]) => (sum && by(reason).length > 0 ? [sum(by(reason))] : []));
  const found = (is) => checks.filter(({ result }) => is(result)).map(({ target }) => placeName(target));
  const steps = found(({ state }) => state === "action-needed");
  if (down.length > 0) {
    const also = steps.length > 0 ? [`One step is left on ${listed(steps)}`] : [];
    return { tone: "warning", label: assignedTargets.some(({ status }) => status === "active") ? "Partly working" : "Not working", detail: [...down, ...also].join(". ") };
  }
  if (steps.length > 0) return { tone: "warning", label: "One step left", detail: `On ${listed(steps)}` };
  const unsure = found(({ state, reason }) => state === "unknown" && reason !== "not_checked");
  if (unsure.length > 0) return { tone: "warning", label: "Running, not checked", detail: `Kiroshi cannot tell what is left to do on ${listed(unsure)}` };
  const unchecked = found(({ reason }) => reason === "not_checked");
  if (unchecked.length > 0) return { tone: "neutral", label: "Running, not checked", detail: `Kiroshi has not checked ${listed(unchecked)} yet` };
  return { tone: "success", label: "Working" };
}

/**
 * What a plugin's code can read: a sentence for its backend and one for its part in T3 Code, and what that
 * includes. `reaches` are the places its backend runs on, with what the Controller lists for each. The
 * Controller also loads every backend once to check it.
 */
export function codeCanRead({ controllerReach, hasFrontend }, reaches) {
  const accounts = [{ target: { kind: "controller" }, reach: controllerReach }, ...reaches].filter(({ reach }) => reach?.kind === "account");
  const reads = (store) => accounts.some(({ reach }) => reach.stores.includes(store));
  const servers = [...new Set(accounts.filter(({ target }) => target.kind === "agent").map(({ target }) => placeName(target)))];
  const machines = [...(accounts.some(({ target }) => target.kind === "controller") ? ["the Kiroshi Controller's machine"] : []), ...servers];
  const sentences = [
    ...(machines.length > 0 ? [`On ${listed(machines)}, its code can read everything that the account Kiroshi runs under can read there.`] : []),
    ...(hasFrontend ? ["In T3 Code, it can do everything that T3 Code's own window can do."] : []),
  ];
  const details = [
    ...(reads("controller") ? ["Everything Kiroshi stores: sign-ins, settings and the data of every plugin"] : []),
    ...(servers.length > 0 ? [`On ${listed(servers)}: the T3 Code sign-ins of everyone who uses a plugin there`] : []),
    ...(servers.length === 0 && reads("agent") ? ["The T3 Code sign-ins of everyone who uses a plugin on the server beside it"] : []),
    ...(hasFrontend ? ["What T3 Code shows and keeps, its connections to servers included"] : []),
  ];
  return { sentences, details };
}

/** What the exposure of each chosen place says, for the request that confirms it. A place an owner's policy keeps is always one of them. */
export const exposureOf = (places, chosen) => places.flatMap((place) => (place.exposure && (place.byPolicy || chosen(place)) ? [place.exposure] : []));
