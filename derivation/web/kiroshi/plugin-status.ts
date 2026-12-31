// What Settings → Plugins says of each plugin and of each place it runs, in the words the Controller's own
// page uses (packages/service/src/extensions/ui/words.js). The plugin settings design gives the states. Pure.
import { idKey } from "../frontend-extensions/index.ts";
import type { LiveActivationState, ServerConnection } from "./activation.ts";
import type { ContributionFailure } from "./contribution-failures.ts";
import { configuredPlugins, missingAccess, needsSetup, targetAvailability, type ConfigurationView, type InstalledPlugin, type PlacementReason, type PluginSettingsState } from "./plugin-settings.ts";

export type Tone = "success" | "warning" | "secondary";
/** Where a plugin runs. `connection` says how connecting the server for this person stands, when this window has the server. */
export type Placement = InstalledPlugin["assignedTargets"][number] & { readonly connection?: ServerConnection; readonly isWaiting?: true };

export interface PluginStatus {
  readonly label: string;
  readonly tone: Tone;
  /** What is wrong, in one sentence, or null when nothing is. */
  readonly problem: string | null;
  /** Whether the plugin waits for something this person can do here. */
  readonly needsPerson: boolean;
  /** What the button that opens the plugin's page says, when it is not "Settings". */
  readonly action?: "Set up" | "Review";
  /** What the plugin's page says above its settings, when nothing there helps. */
  readonly notice?: { readonly title: string; readonly text: string };
}

/** A plugin as the list shows it. `plugin` is undefined when the configuration names one that is not installed. */
export interface PluginRow {
  readonly pluginId: string;
  readonly title: string;
  readonly description: string | undefined;
  readonly plugin: InstalledPlugin | undefined;
  readonly status: PluginStatus;
}

const LIST = new Intl.ListFormat("en-GB");
export const listed = (names: readonly string[]): string => LIST.format(names);
const are = (names: readonly string[]): string => (names.length === 1 ? "is" : "are");

const ACCESS_TEXT: Readonly<Record<string, string>> = {
  "config.read": "Read your settings for this plugin",
  "state.read": "Read what it saved for you",
  "state.write": "Save data for you",
  "shared.read": "Read data shared by everyone who uses this plugin here, including who last changed it",
  "shared.write": "Add, change and delete data shared by everyone who uses this plugin here, shown with your name",
  "thread.read": "Read the thread you use it in",
  "thread.command": "Act in the thread you use it in",
  "message.check": "See when you send a message, and hold it back. Kiroshi does not give it the message",
  "connection.call": "Call an external service",
  "plugin.invoke": "Run another plugin",
};

export function accessText(access: string, pluginId: string): string {
  const [name = access, scope] = access.split(/:(.*)/su);
  if (name === "plugin.invoke" && scope === pluginId) return "Run another part of this plugin";
  if (access === "plugin.invoke") return "Run any plugin you use";
  return `${ACCESS_TEXT[name] ?? name}${scope ? ` (${scope})` : ""}`;
}

/** Who stands behind a package: its scope, or the maintainers that npm names, which only service owners get. */
export function publisherOf({ packageName, source }: InstalledPlugin): string | undefined {
  if (packageName.startsWith("@")) return packageName.slice(1, packageName.indexOf("/"));
  return source?.owner?.kind === "maintainers" ? listed(source.owner.names) : undefined;
}

export const placeName = ({ target }: Placement): string => (target.kind === "controller" ? "Kiroshi Controller" : (target.label ?? target.agentId));

/** What stops a plugin in one place, and the same of several places for the list. */
interface Obstacle {
  readonly label: string;
  readonly ownerLabel?: string;
  readonly tone?: Tone;
  readonly detail?: (owner: boolean) => string;
  readonly sum: (names: readonly string[], owner: boolean) => string;
}

const OBSTACLES: Readonly<Record<PlacementReason, Obstacle>> = {
  reconciling: { label: "Installing", tone: "secondary", sum: (names) => `${listed(names)} ${are(names)} still installing it` },
  exposure_unconfirmed: {
    label: "Waiting for approval",
    ownerLabel: "Waiting for you",
    detail: (owner) => `It starts here once ${owner ? "you allow" : "a service owner allows"} what its code can read.`,
    sum: (names, owner) => `${owner ? "You have" : "A service owner has"} to allow what its code can read on ${listed(names)}`,
  },
  agent_disconnected: { label: "Offline", sum: (names) => `${listed(names)} ${are(names)} offline` },
  agent_pending: { label: "Waiting for approval", detail: () => "This server asked to join and nobody approved it yet.", sum: (names) => `${listed(names)} ${names.length === 1 ? "waits" : "wait"} for approval` },
  server_unavailable: { label: "T3 Code does not answer", detail: () => "Kiroshi runs there, and cannot reach the T3 Code server beside it.", sum: (names) => `T3 Code does not answer on ${listed(names)}` },
  server_unconfirmed: { label: "Not paired yet", detail: () => "It connects by itself when you open T3 Code with this server.", sum: (names) => `${listed(names)} ${are(names)} not paired yet` },
  server_changed: { label: "Another server answers", detail: () => "The T3 Code server there is not the one you paired.", sum: (names) => `Another T3 Code server answers on ${listed(names)}` },
  incompatible: { label: "Cannot run here", detail: () => "This version of the plugin cannot run there.", sum: (names) => `${listed(names)} cannot run it` },
};

/** What keeps a server of this window from being connected, and what helps. */
const CONNECTIONS: Readonly<Record<Exclude<ServerConnection["state"], "connecting">, { readonly label: string; readonly problem: (server: string) => string; readonly help: (connection: ServerConnection, owner: boolean) => string }>> = {
  ended: {
    label: "Not connected",
    problem: (server) => `Kiroshi's connection to ${server} was ended.`,
    help: () => "Turn this plugin off and on again to connect it.",
  },
  no_access: {
    label: "Not connected",
    problem: (server) => `Your access to ${server} does not allow connecting Kiroshi.`,
    help: () => "Connecting needs the Manage access permission there. Ask the person who runs the server for a pairing link that has it, and add the server to T3 Code again.",
  },
  failed: {
    label: "Not connected",
    problem: (server) => `Kiroshi could not connect to ${server}.`,
    help: ({ message }) => `Turn this plugin off and on again to try once more, and tell a service owner when that does not help. What went wrong: ${message}`,
  },
  server_offline: { label: "Offline", problem: (server) => `T3 Code is not connected to ${server} right now.`, help: () => "Kiroshi connects to it by itself when T3 Code does." },
  agent_disconnected: { label: "Offline", problem: (server) => `Kiroshi is offline on ${server}.`, help: () => "It connects by itself when it is back." },
  agent_pending: {
    label: "Waiting for approval",
    problem: (server) => `${server} waits for approval.`,
    help: (_, owner) => `It asked to join Kiroshi, and ${owner ? "you have" : "a service owner has"} to approve it. It connects by itself after that.`,
  },
  server_unavailable: { label: "T3 Code does not answer", problem: (server) => `Kiroshi cannot reach T3 Code on ${server}.`, help: () => "It connects by itself when T3 Code answers there again." },
  server_changed: { label: "Another server answers", problem: (server) => `Another T3 Code server answers on ${server} than the one that was approved.`, help: () => "Tell a service owner." },
};

/** Where a plugin runs, with the servers of this window that wait to be connected for it. The Controller names those only here, except to service owners. */
export function placesOf({ pluginId, assignedTargets }: InstalledPlugin, connections: readonly ServerConnection[]): readonly Placement[] {
  const waiting = connections.filter(({ plugins }) => plugins.includes(pluginId));
  const known = assignedTargets.map((place): Placement => {
    const connection = place.paired || place.target.kind === "controller" ? undefined : waiting.find(({ environmentId }) => environmentId === (place.target as { readonly environmentId?: string }).environmentId);
    return connection ? { ...place, connection } : place;
  });
  const named = waiting.filter(({ environmentId }) => !assignedTargets.some(({ target }) => target.kind !== "controller" && target.environmentId === environmentId));
  return [...known, ...named.map((connection): Placement => ({ target: { kind: "agent", agentId: connection.environmentId, environmentId: connection.environmentId, label: connection.label }, status: "inactive", paired: false, connection, isWaiting: true }))];
}

/** Tells the places of one list apart. A server that waits has no Agent that this person may know of, so it goes by its own ID, whatever that is. */
export const placeKey = ({ target, isWaiting }: Placement): string => (target.kind === "controller" ? idKey("controller") : isWaiting ? idKey("server", target.environmentId ?? "") : idKey("agent", target.agentId));

/** Pairing a server helps only when nothing else stops the plugin there. */
const BEFORE_PAIRING: readonly (PlacementReason | undefined)[] = ["incompatible", "exposure_unconfirmed", "agent_pending"];

/** What stops a plugin in a place for this person, or null when it runs there for them. */
function obstacle({ status, reason, paired }: Placement): PlacementReason | null {
  if (!paired && !BEFORE_PAIRING.includes(reason)) return "server_unconfirmed";
  return status === "active" ? null : (reason ?? "reconciling");
}

export function placeStatus(place: Placement, owner: boolean): { readonly label: string; readonly tone: Tone; readonly detail: string | undefined } | null {
  const { connection } = place;
  if (connection?.state === "connecting") return { label: "Connecting", tone: "secondary", detail: undefined };
  if (connection) {
    const { label, help } = CONNECTIONS[connection.state];
    return { label, tone: "warning", detail: help(connection, owner) };
  }
  const reason = obstacle(place);
  if (reason === null) return null;
  const { label, ownerLabel = label, tone = "warning", detail } = OBSTACLES[reason];
  return { label: owner ? ownerLabel : label, tone, detail: detail?.(owner) };
}

const SETTINGS_STAY = "You can still change its settings.";

/** How a plugin that is on, allowed and trusted does in its places. */
function runningStatus(assignedTargets: readonly Placement[], owner: boolean): PluginStatus {
  const theirs = assignedTargets.filter(({ paired }) => paired);
  const places = theirs.length > 0 ? theirs : assignedTargets;
  const named = (...reasons: readonly PlacementReason[]) => places.filter((place) => reasons.includes(obstacle(place)!)).map(placeName);
  const unreachable = named("agent_disconnected", "server_unavailable");
  const waits = { tone: "warning", needsPerson: false } as const;
  const blocked = assignedTargets.flatMap((place) => {
    const { connection } = place;
    return connection && connection.state !== "connecting" ? [{ place, connection, ...CONNECTIONS[connection.state] }] : [];
  });
  const problems = blocked.map(({ place, problem }) => problem(placeName(place)));
  switch (targetAvailability({ assignedTargets })) {
    case "active":
      return { label: "On", tone: "success", problem: [...(unreachable.length > 0 ? [`Not on ${listed(unreachable)}, which ${are(unreachable)} offline.`] : []), ...problems].join(" ") || null, needsPerson: false };
    case "offline": {
      const text = `This plugin runs only there, and the ${unreachable.length === 1 ? "server" : "servers"} cannot be reached. It comes back by itself. ${SETTINGS_STAY}`;
      return { ...waits, label: "Offline", problem: `Runs on ${listed(unreachable)}, which cannot be reached. It comes back by itself.`, notice: { title: `Waiting for ${listed(unreachable)}`, text } };
    }
    case "unassigned": {
      if (assignedTargets.some(({ connection }) => connection?.state === "connecting")) return { label: "Connecting", tone: "secondary", problem: null, needsPerson: false };
      if (blocked.length > 0) {
        const [first] = blocked;
        const names = blocked.map(({ place }) => placeName(place));
        const text = blocked.map(({ place, connection, problem, help }) => `${problem(placeName(place))} ${help(connection, owner)}`).join(" ");
        return { ...waits, label: first!.label, problem: problems.join(" "), notice: { title: `${listed(names)} ${are(names)} not connected`, text: `${text} You can still change the plugin's settings.` } };
      }
      const unpaired = named("server_unconfirmed");
      if (unpaired.length > 0) {
        const text = `This plugin runs only there. It connects by itself when you open T3 Code with ${unpaired.length === 1 ? "that server" : "one of those servers"}. ${SETTINGS_STAY}`;
        return { ...waits, label: "Not paired yet", problem: `Runs on ${listed(unpaired)}, which this window does not have.`, notice: { title: `${listed(unpaired)} ${are(unpaired)} not paired yet`, text } };
      }
      if (assignedTargets.length === 0) {
        const text = owner
          ? "Choose where it runs under Manage plugins."
          : "A service owner chooses where it runs. It runs neither in Kiroshi itself nor on a T3 Code server that this window has.";
        return { ...waits, label: "Not assigned", problem: "It does not run anywhere that you can use yet.", notice: { title: "Not running anywhere yet", text: `${text} ${SETTINGS_STAY}` } };
      }
    }
  }
  const reasons = [...new Set(places.map(obstacle))].flatMap((reason) => (reason === null ? [] : [`${OBSTACLES[reason].sum(named(reason), owner)}.`]));
  return unavailable(reasons.join(" "));
}

const unavailable = (problem: string): PluginStatus => ({ label: "Unavailable", tone: "warning", problem, needsPerson: false, notice: { title: "It cannot run right now", text: `${problem} ${SETTINGS_STAY}` } });

export function pluginTitle({ schemas }: ConfigurationView, pluginId: string): string {
  return (Object.hasOwn(schemas, pluginId) ? schemas[pluginId]!.title : undefined) ?? pluginId;
}

/** What is wrong with a plugin that runs, in the window that shows this. */
function windowStatus(running: PluginStatus, pluginId: string, { loadDiagnostics }: LiveActivationState, failures: readonly Pick<ContributionFailure, "pluginId" | "title">[]): PluginStatus {
  const failure = loadDiagnostics.find((diagnostic) => diagnostic.pluginId === pluginId);
  if (failure !== undefined) {
    const missing = "What it adds to this window is missing.";
    const text = `${missing} Reload T3 Code to try again, and tell a service owner when that does not help. What went wrong: ${failure.message}`;
    return { label: "Not loaded", tone: "warning", problem: `Its part in T3 Code did not load. ${missing}`, needsPerson: false, notice: { title: "Its part in T3 Code did not load", text } };
  }
  const stopped = [...new Set(failures.filter((entry) => entry.pluginId === pluginId).map(({ title }) => title))];
  if (stopped.length === 0) return running;
  const problem = `${listed(stopped)} ${stopped.length === 1 ? "does" : "do"} not work in this window.`;
  return { ...running, problem: running.problem === null ? problem : `${problem} ${running.problem}` };
}

/** The first state that applies, in the order of the plugin settings design. */
function statusOf(configuration: ConfigurationView, plugin: InstalledPlugin | undefined, pluginId: string, activation: LiveActivationState, failures: readonly Pick<ContributionFailure, "pluginId" | "title">[]): PluginStatus {
  const enabled = Object.hasOwn(configuration.effective.plugins, pluginId) && configuration.effective.plugins[pluginId]!.enabled;
  const missing = plugin ? null : "Your settings name this plugin, but it is not installed.";
  if (plugin?.setup && needsSetup(plugin) && activation.status !== "reconnecting") {
    const waits = plugin.setup.missing.settings.length > 0 ? "It needs a few details from you." : "It waits until you allow what it wants to do.";
    return { label: "Set up needed", tone: "warning", problem: `Your team requires this. ${waits}`, needsPerson: true, action: "Set up" };
  }
  if (!enabled) return { label: "Off", tone: "secondary", problem: missing, needsPerson: false };
  if (activation.status === "reconnecting") return { label: "Paused", tone: "secondary", problem: null, needsPerson: false };
  if (!plugin) return { label: "Not installed", tone: "warning", problem: missing, needsPerson: false, notice: { title: "Not installed", text: `${missing} A service owner can add it.` } };
  if (missingAccess(plugin).length > 0) return { label: "Needs permission", tone: "warning", problem: "It waits until you allow what it wants to do.", needsPerson: true, action: "Review" };
  if (plugin.trust.revokedAt !== null) return unavailable("A service owner no longer trusts this version.");
  const status = runningStatus(placesOf(plugin, activation.serverConnections), activation.user?.owner === true);
  // Only the activation knows about the plugins that a plugin needs.
  const dependency = activation.suspendedByPlugin[pluginId]?.dependency;
  if (status.label !== "On") return status;
  if (dependency !== undefined) return unavailable(`It needs ${pluginTitle(configuration, dependency)}, which does not work for you right now.`);
  return windowStatus(status, pluginId, activation, failures);
}

/**
 * Every installed plugin and every one the configuration names: those that wait for the person first,
 * then by title. `failures` are the widgets and thread fields that stopped in this window.
 */
export function pluginRows({ configuration, plugins }: PluginSettingsState, activation: LiveActivationState, failures: readonly Pick<ContributionFailure, "pluginId" | "title">[] = []): readonly PluginRow[] {
  if (configuration === null) return [];
  const rows = [...new Set([...plugins.map(({ pluginId }) => pluginId), ...configuredPlugins(configuration)])].map((pluginId): PluginRow => {
    const plugin = plugins.find((entry) => entry.pluginId === pluginId);
    const status = statusOf(configuration, plugin, pluginId, activation, failures);
    const refused = activation.status !== "reconnecting" && configuration.conflicts.some((conflict) => conflict.pluginId === pluginId);
    return {
      pluginId,
      title: pluginTitle(configuration, pluginId),
      description: Object.hasOwn(configuration.schemas, pluginId) ? configuration.schemas[pluginId]!.description : undefined,
      plugin,
      status: refused ? { ...status, problem: "Some of your settings for it are not in use.", needsPerson: true, action: "Review" } : status,
    };
  });
  return rows.sort((a, b) => Number(b.status.needsPerson) - Number(a.status.needsPerson) || a.title.localeCompare(b.title) || a.pluginId.localeCompare(b.pluginId));
}
