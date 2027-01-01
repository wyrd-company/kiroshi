// What the plugin pages say, in the words of the people who read them.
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

/** What the Controller said, closed so that a sentence can follow. */
const closed = (message) => (!message ? "Kiroshi refused it." : /[.!?]$/u.test(message) ? message : `${message}.`);

/** Why a package from a folder or a registry was not read, for the owner who chose it: a title when it is another than `title`, and what to do. `then` says what stays. */
export const whyUnread = ({ code, message }, from, title, then) => code === "not_found" && from.kind === "local"
  ? [`There is no folder ${from.directory}`, `Check its path. Kiroshi looks for it on the machine that the Controller runs on. ${then}`]
  : [title, `${closed(message)} ${then}`];

/** Why a version from a folder is another than its author wrote, or undefined when it is not. */
export const countedInstall = (source, version) => source?.version && `Its package.json says ${source.version}. Kiroshi counts each install of it from the folder, so this one is ${version}.`;

/** An installed package and where it came from, inside a sentence. */
export const originOf = ({ packageName, source }) => `${packageName} from ${sourceName(source).replace(/^A /u, "a ")}`;

export { accessText, useLines } from "./plugin-uses.js";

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
  if (result.state === "ready") return STATES.active;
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

/** What the code of a plugin can do, or nothing for one that is held to what it declares. */
export const codeRuns = (reach, whose = "Its") => (reach?.kind === "account" ? `${whose} code runs with Kiroshi's own rights. ` : "");

/**
 * What a plugin's code can read: a sentence for its backend and one for its part in T3 Code, and what that
 * includes. `reaches` are the places its backend runs on, with what the Controller lists for each. The
 * Controller also loads backends for validation and, when supported, setup checks.
 */
export function codeCanRead({ controllerReach, hasFrontend }, reaches) {
  const accounts = [{ target: { kind: "controller" }, reach: controllerReach }, ...reaches].filter(({ reach }) => reach?.kind === "account");
  const reads = (store) => accounts.some(({ reach }) => reach.stores.includes(store));
  const servers = [...new Set(accounts.filter(({ target }) => target.kind === "agent").map(({ target }) => placeName(target)))];
  const checksOnly = controllerReach?.kind === "account" && !reaches.some(({ target }) => target.kind === "controller");
  const machines = [...(!checksOnly && accounts.some(({ target }) => target.kind === "controller") ? ["the Kiroshi Controller's machine"] : []), ...servers];
  const sentences = [
    ...(checksOnly ? ["The Controller still loads the code to check the plugin. During checks, the code can read everything Kiroshi can read on the Controller."] : []),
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
