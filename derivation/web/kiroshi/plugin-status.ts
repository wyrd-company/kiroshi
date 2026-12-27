// What Settings → Plugins says of each plugin and of each place it runs, in the words the Controller's own
// page uses (packages/service/src/extensions/ui/words.js). The plugin settings design gives the states. Pure.
import type { LiveActivationState } from "./activation.ts";
import type { ContributionFailure } from "./contribution-failures.ts";
import { configuredPlugins, missingAccess, targetAvailability, type ConfigurationView, type InstalledPlugin, type PlacementReason, type PluginSettingsState } from "./plugin-settings.ts";

export type Tone = "success" | "warning" | "secondary";
export type Placement = InstalledPlugin["assignedTargets"][number];

export interface PluginStatus {
  readonly label: string;
  readonly tone: Tone;
  /** What is wrong, in one sentence, or null when nothing is. */
  readonly problem: string | null;
  /** Whether the plugin waits for something this person can do here. */
  readonly needsPerson: boolean;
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
const listed = (names: readonly string[]): string => LIST.format(names);
const are = (names: readonly string[]): string => (names.length === 1 ? "is" : "are");

const ACCESS_TEXT: Readonly<Record<string, string>> = {
  "config.read": "Read your settings for this plugin",
  "state.read": "Read what it saved for you",
  "state.write": "Save data for you",
  "shared.read": "Read data shared by everyone who uses this plugin here, including who last changed it",
  "shared.write": "Add, change and delete data shared by everyone who uses this plugin here, shown with your name",
  "thread.read": "Read the thread you use it in",
  "thread.command": "Act in the thread you use it in",
  "connection.call": "Call an external service",
  "plugin.invoke": "Run another plugin",
};

export function accessText(access: string): string {
  const [name = access, scope] = access.split(/:(.*)/su);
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
  server_unconfirmed: { label: "Not paired yet", detail: () => "It starts here once you pair this T3 Code server with Kiroshi.", sum: (names) => `${listed(names)} ${are(names)} not paired yet` },
  server_changed: { label: "Another server answers", detail: () => "The T3 Code server there is not the one you paired.", sum: (names) => `Another T3 Code server answers on ${listed(names)}` },
  incompatible: { label: "Cannot run here", detail: () => "This version of the plugin cannot run there.", sum: (names) => `${listed(names)} cannot run it` },
};

/** Pairing a server helps only when nothing else stops the plugin there. */
const BEFORE_PAIRING: readonly (PlacementReason | undefined)[] = ["incompatible", "exposure_unconfirmed", "agent_pending"];

/** What stops a plugin in a place for this person, or null when it runs there for them. */
function obstacle({ status, reason, paired }: Placement): PlacementReason | null {
  if (!paired && !BEFORE_PAIRING.includes(reason)) return "server_unconfirmed";
  return status === "active" ? null : (reason ?? "reconciling");
}

export function placeStatus(place: Placement, owner: boolean): { readonly label: string; readonly tone: Tone; readonly detail: string | undefined } | null {
  const reason = obstacle(place);
  if (reason === null) return null;
  const { label, ownerLabel = label, tone = "warning", detail } = OBSTACLES[reason];
  return { label: owner ? ownerLabel : label, tone, detail: detail?.(owner) };
}

const SETTINGS_STAY = "You can still change its settings.";

/** How a plugin that is on, allowed and trusted does in its places. */
function runningStatus({ assignedTargets }: InstalledPlugin, owner: boolean): PluginStatus {
  const theirs = assignedTargets.filter(({ paired }) => paired);
  const places = theirs.length > 0 ? theirs : assignedTargets;
  const named = (...reasons: readonly PlacementReason[]) => places.filter((place) => reasons.includes(obstacle(place)!)).map(placeName);
  const unreachable = named("agent_disconnected", "server_unavailable");
  const waits = { tone: "warning", needsPerson: false } as const;
  switch (targetAvailability({ assignedTargets })) {
    case "active":
      return { label: "On", tone: "success", problem: unreachable.length > 0 ? `Not on ${listed(unreachable)}, which ${are(unreachable)} offline.` : null, needsPerson: false };
    case "offline": {
      const text = `This plugin runs only there, and the ${unreachable.length === 1 ? "server" : "servers"} cannot be reached. It comes back by itself. ${SETTINGS_STAY}`;
      return { ...waits, label: "Offline", problem: `Runs on ${listed(unreachable)}, which cannot be reached. It comes back by itself.`, notice: { title: `Waiting for ${listed(unreachable)}`, text } };
    }
    case "unassigned": {
      const unpaired = named("server_unconfirmed");
      if (unpaired.length > 0) {
        const text = `This plugin starts there once you pair ${unpaired.length === 1 ? "that T3 Code server" : "one of those T3 Code servers"} with Kiroshi. ${SETTINGS_STAY}`;
        return { ...waits, label: "Not paired yet", problem: `Runs on ${listed(unpaired)}, which you have not paired with Kiroshi yet.`, notice: { title: `${listed(unpaired)} ${are(unpaired)} not paired yet`, text } };
      }
      if (assignedTargets.length === 0) {
        const text = owner
          ? "Choose where it runs under Manage plugins."
          : "A service owner chooses where it runs. On a T3 Code server, it starts for you once you pair that server with Kiroshi.";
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
  if (!enabled) return { label: "Off", tone: "secondary", problem: missing, needsPerson: false };
  if (activation.status === "reconnecting") return { label: "Paused", tone: "secondary", problem: null, needsPerson: false };
  if (!plugin) return { label: "Not installed", tone: "warning", problem: missing, needsPerson: false, notice: { title: "Not installed", text: `${missing} A service owner can add it.` } };
  if (missingAccess(plugin).length > 0) return { label: "Needs permission", tone: "warning", problem: "It waits until you allow what it wants to do.", needsPerson: true };
  if (plugin.trust.revokedAt !== null) return unavailable("A service owner no longer trusts this version.");
  const status = runningStatus(plugin, activation.user?.owner === true);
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
      status: refused ? { ...status, problem: "Some of your settings for it are not in use.", needsPerson: true } : status,
    };
  });
  return rows.sort((a, b) => Number(b.status.needsPerson) - Number(a.status.needsPerson) || a.title.localeCompare(b.title) || a.pluginId.localeCompare(b.pluginId));
}
