// A made-up Controller for the browser tests about setting up required plugins, behind Kiroshi's own runtime.
import { afterAll, expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { stubGlobal } from "../../../test/render";
import { getKiroshiActivation } from "./activation.ts";

export const CONTROLLER = "http://127.0.0.1:3780";
export const ID = "git-identity";
/** The code that the browser shows after signing in. */
export const CODE = "ABCD-EFGH";
export const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 ana@laptop";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Fails as a request does whose time is up. */
export const ended = (signal?: AbortSignal | null) => new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error)));

type Layers = { id: string; name: string; plugins: Record<string, { enabled: boolean; settings?: Record<string, unknown> }> }[];

export const plugin = (pluginId: string, title: string, settings: object, required: string[] = []) => ({
  pluginId, version: "1.0.0", packageName: `@northwind/${pluginId}`, hasFrontend: false, access: { required, optional: [] }, userGrants: [] as string[], trust: { revokedAt: null },
  assignedTargets: [{ target: { kind: "controller" }, status: "active", paired: true }], configuration: { title, description: `What ${title} does.`, settings },
});

/** A plugin that asks each person for their Git identity, as the plugin settings design declares it, and one with a setting that the team sets. */
const team = () => [
  plugin(ID, "Git Identity", {
    emailOverrides: { type: "object", title: "Email for specific owners or hosts", own: true, entries: { key: { title: "Owner or host" }, value: { title: "Email", format: "email" } } },
    name: { type: "string", title: "Name", description: "Shown as the author of your commits.", own: true, suggest: "account.name", minLength: 1 },
    defaultEmail: { type: "string", title: "Default email", own: true, suggest: "account.email", format: "email" },
    sshPublicKey: { type: "string", title: "SSH public key", own: true, format: "multiline", pattern: "ssh-ed25519 \\S+( .*)?", patternHint: "Paste the public key." },
    signCommits: { type: "boolean", title: "Sign commits", own: true },
  }, ["config.read"]),
  plugin("branch-names", "Branch Names", { prefix: { type: "string", title: "Prefix", maxLength: 10 } }),
];

function fakeController() {
  const world = {
    user: { userId: "ana", name: "Ana Lee", email: "ana@example.com", owner: false },
    plugins: team(),
    required: { [ID]: { settings: ["name", "defaultEmail", "sshPublicKey"], first: false } } as Record<string, { settings: string[]; first: boolean }>,
    layers: [] as Layers,
    /** What a save has to pass, beside the rules below. */
    refuses: (_layers: Layers): unknown[] => [],
    refusesGrants: false,
    /** Runs when the request named here was carried out, before the window has its answer. */
    after: {} as Record<string, () => void>,
    down: false,
    /** What an answer waits for on its way to the window, by the last part of its address. */
    held: {} as Record<string, Promise<void>>,
    /** What answers a request instead of the Controller, by the last part of its address. */
    instead: {} as Record<string, (signal?: AbortSignal | null) => Response | Promise<Response>>,
    /** What the signed configuration says. */
    signInRequired: false,
    /** Whether the identity provider answers. */
    provider: true,
    /** Whether the Controller cannot list the plugins. */
    broken: false,
    revision: 1,
    requests: [] as string[],
  };
  const settingsOf = (pluginId: string) => world.layers.at(-1)?.plugins[pluginId]?.settings ?? {};
  const conflictsIn = (layers: Layers) => {
    const settings = layers.at(-1)?.plugins[ID]?.settings ?? {};
    const refusal = (setting: string, text: string) => ({ code: "invalid_setting_value", layerName: "Personal", pluginId: ID, setting, message: `Setting "${setting}" on "${ID}" from layer "Personal" ${text}` });
    return [
      ...(typeof settings.sshPublicKey === "string" && !settings.sshPublicKey.startsWith("ssh-ed25519 ") ? [refusal("sshPublicKey", "does not have the form it needs. Paste the public key.")] : []),
      ...(typeof settings.defaultEmail === "string" && !settings.defaultEmail.includes("@") ? [refusal("defaultEmail", "must be an email address.")] : []),
      ...world.refuses(layers),
    ];
  };
  const configuration = () => ({
    base: { target: { revision: 1, layer: { id: "base", name: "Team base", plugins: {} } }, latest: { required: world.required } },
    session: { latestBaseRevision: 1, rolledBack: conflictsIn(world.layers).length > 0 },
    personal: { revision: world.revision, layers: world.layers },
    schemas: Object.fromEntries(world.plugins.map(({ pluginId, configuration: declared }) => [pluginId, declared])),
    effective: { baseRevision: 1, personalRevision: world.revision, plugins: Object.fromEntries(world.plugins.map(({ pluginId }) => [pluginId, { enabled: true, settings: settingsOf(pluginId), provenance: { enabled: null, settings: {} } }])) },
    conflicts: conflictsIn(world.layers),
  });
  const setupOf = ({ pluginId, access, userGrants }: ReturnType<typeof plugin>) => {
    const requirement = world.required[pluginId];
    if (!requirement) return {};
    const refused = conflictsIn(world.layers).map((conflict) => (conflict as { setting: string }).setting);
    const missing = { settings: requirement.settings.filter((key) => !Object.hasOwn(settingsOf(pluginId), key) || refused.includes(key)), access: access.required.filter((name) => !userGrants.includes(name)) };
    return { setup: { first: requirement.first, finished: missing.settings.length + missing.access.length === 0, missing } };
  };
  const { user } = world;
  /** Keeps the answers from now on back until the returned function is called, as a Controller that hangs. They say what was so when they were asked for. */
  const hold = (name: string) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    world.held[name] = promise;
    return () => (delete world.held[name], resolve());
  };
  const answer = async (input: unknown, init?: RequestInit) => {
    const { signal } = init ?? {};
    const name = new URL(String(input), CONTROLLER).pathname.split("/").at(-1)!;
    const waits = world.held[name];
    const response = await (world.instead[name]?.(signal) ?? answerTo(input, init));
    world.after[`${init?.method ?? "GET"} ${name}`]?.();
    if (waits) await Promise.race([waits, ended(signal)]);
    return response;
  };
  const answerTo = async (input: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(input), CONTROLLER);
    const method = init?.method ?? "GET";
    if (method === "PUT" || pathname.endsWith("/grants")) world.requests.push(`${method} ${pathname.split("/").at(-1)}`);
    if (world.down) throw new TypeError("Failed to fetch");
    if (pathname === "/kiroshi-config.json") return json({ kind: "kiroshi-service-configuration", version: 1, origin: CONTROLLER, apiUrl: `${CONTROLLER}/api/`, eventsUrl: "ws://127.0.0.1:3780/ws", signInRequired: world.signInRequired });
    if (pathname === "/api/auth/session") return json({ user });
    if (pathname === "/api/auth/sign-out") return json({});
    if (pathname === "/api/auth/sign-in") {
      return world.provider ? json({ attemptId: "attempt", secret: "secret", authorizationUrl: `${CONTROLLER}/provider` }) : json({ error: { code: "unavailable", reason: "identity_provider_unreachable", message: "The identity provider cannot be reached. T3 Code works without signing in to Kiroshi." } }, 503);
    }
    if (pathname === "/api/auth/sign-in/attempt") {
      const { typedCode } = JSON.parse(String(init?.body)) as { typedCode?: string };
      if (typedCode === undefined) return json({ status: "pending" });
      return json(typedCode === CODE ? { status: "signed_in", session: "a-session", user } : { status: "wrong_value", triesLeft: 4 });
    }
    if (pathname === "/api/frontend/activation") return json({ revision: 1, user, plugins: [], suspended: [] });
    if (pathname === "/api/plugins" && world.broken) return json({ error: { code: "internal", message: "The plugins could not be read." } }, 500);
    if (pathname === "/api/plugins") return json({ plugins: world.plugins.map((entry) => ({ ...entry, ...setupOf(entry) })) });
    if (pathname === "/api/configuration") return json(configuration());
    if (pathname === "/api/configuration/preview") return json({ conflicts: conflictsIn((JSON.parse(String(init?.body)) as { layers: Layers }).layers) });
    if (pathname === "/api/configuration/personal") {
      const { layers, expectedRevision } = JSON.parse(String(init?.body)) as { layers: Layers; expectedRevision: number };
      if (expectedRevision !== world.revision) return json({ error: { message: "Personal settings changed." } }, 409);
      const conflicts = conflictsIn(layers);
      if (conflicts.length > 0) return json({ error: { message: "The settings are not valid.", conflicts } }, 422);
      world.layers = layers;
      world.revision += 1;
      return json({ configuration: configuration() });
    }
    if (pathname.endsWith("/grants")) {
      if (world.refusesGrants) return json({ error: { code: "internal", message: "The permission could not be stored." } }, 500);
      const entry = world.plugins.find(({ pluginId }) => pathname.includes(`/${pluginId}/`))!;
      const { access } = JSON.parse(String(init?.body)) as { access: string[] };
      entry.userGrants = method === "POST" ? [...entry.userGrants, ...access] : entry.userGrants.filter((name) => !access.includes(name));
      return json({ granted: entry.userGrants });
    }
    return json({ error: { message: `No ${method} ${pathname}` } }, 404);
  };
  return { world, answer, settingsOf, hold };
}

let served = 0;
/**
 * Gives the window the frontend of each of these plugins, as the Controller does: only once the person has
 * allowed all that the plugin requires, and anew when that changes. The window loads it as it would a plugin's.
 */
export function serveFrontends(world: ReturnType<typeof fakeController>["world"], definitions: Readonly<Record<string, unknown>>): void {
  (globalThis as { kiroshiFrontends?: unknown }).kiroshiFrontends = definitions;
  // A browser keeps a module by its address, so each of these gets one of its own.
  const release = `${(served += 1)}`;
  world.instead.activation = () => {
    const plugins = world.plugins.flatMap(({ pluginId, version, access, userGrants }) =>
      Object.hasOwn(definitions, pluginId) && access.required.every((name) => userGrants.includes(name))
        ? [{ pluginId, version, integrity: release, bundlePath: `data:text/javascript,export default globalThis.kiroshiFrontends[${JSON.stringify(pluginId)}]//`, apiBundlePath: "", runtime: null, activeTargets: [{ kind: "controller" }], grants: { ...access, granted: userGrants, missingRequired: [] } }]
        : [],
    );
    return json({ revision: 1, user: world.user, plugins, suspended: [] });
  };
  world.after["POST grants"] = () => announce("availability");
}

export let controller = fakeController();
/** Tells the open window about a change on the Controller. */
export let announce = (_topic: string): void => {};
const socket = stubGlobal("WebSocket", class {
  addEventListener(type: string, listener: (event: { data: string }) => void) {
    if (type === "message") announce = (topic) => listener({ data: JSON.stringify({ type: "event", event: { topic } }) });
  }
  send() {}
  close() {}
});
afterAll(() => socket[Symbol.dispose]());

// Activation captures fetch when it is created. Restore T3 Code's discovery handler before the app
// can ask the fake Controller for its environment and get a 404.
function controllerActivation() {
  using _fetch = stubGlobal("fetch", (input: unknown, init?: RequestInit) => controller.answer(input, init));
  return getKiroshiActivation();
}
export const activation = controllerActivation();

/** Puts another Controller behind the window, on which Ana is signed in or nobody is. */
export async function startOver(change: (world: ReturnType<typeof fakeController>["world"]) => void, { signedIn = true } = {}): Promise<void> {
  await page.viewport(1280, 900);
  controller = fakeController();
  change(controller.world);
  await activation.start();
  if (signedIn) expect(await activation.setSession("a-session")).toBe(true);
  else await activation.readConfiguration();
}
