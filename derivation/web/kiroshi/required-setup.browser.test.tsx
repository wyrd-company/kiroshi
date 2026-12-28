// Setting up a required plugin as a new person does: the question, the line in the sidebar and the form,
// with Kiroshi's own runtime behind them and a made-up Controller. It runs with upstream's browser suite.
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { afterAll, afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// Without this, the stock settings scope keeps looking for a T3 Code server.
vi.mock(import("../../state/environments"), async (original) => ({ ...(await original()), useEnvironments: (() => ({ environments: [] })) as never }));

import "../../index.css";
import { render, stubGlobal } from "../../../test/render";
import { getKiroshiActivation } from "./activation.ts";
import { ASKED_SETUPS_STORAGE_KEY } from "./asked-setups.ts";
import { KiroshiSetupDialog } from "./required-setup.tsx";
import { KiroshiPluginsSettingsPage } from "./settings-page.tsx";
import { KiroshiSidebarLine } from "./sign-in.tsx";

const CONTROLLER = "http://127.0.0.1:3780";
const ID = "git-identity";
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 ana@laptop";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Layers = { id: string; name: string; plugins: Record<string, { enabled: boolean; settings?: Record<string, unknown> }> }[];

const plugin = (pluginId: string, title: string, settings: object, required: string[] = []) => ({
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
    plugins: team(),
    required: { [ID]: { settings: ["name", "defaultEmail", "sshPublicKey"], first: false } } as Record<string, { settings: string[]; first: boolean }>,
    layers: [] as Layers,
    /** What a save has to pass, beside the rules below. */
    refuses: (_layers: Layers): unknown[] => [],
    refusesGrants: false,
    /** Runs when the request named here was carried out, before the window has its answer. */
    after: {} as Record<string, () => void>,
    down: false,
    /** Whether it cannot list the plugins. */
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
  const user = { userId: "ana", name: "Ana Lee", email: "ana@example.com", owner: false };
  const answer = async (input: unknown, init?: RequestInit) => {
    const response = await answerTo(input, init);
    world.after[`${init?.method ?? "GET"} ${new URL(String(input), CONTROLLER).pathname.split("/").at(-1)}`]?.();
    return response;
  };
  const answerTo = async (input: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(input), CONTROLLER);
    const method = init?.method ?? "GET";
    if (method === "PUT" || pathname.endsWith("/grants")) world.requests.push(`${method} ${pathname.split("/").at(-1)}`);
    if (pathname === "/kiroshi-config.json") return json({ kind: "kiroshi-service-configuration", version: 1, origin: CONTROLLER, apiUrl: `${CONTROLLER}/api/`, eventsUrl: "ws://127.0.0.1:3780/ws" });
    if (world.down) throw new TypeError("Failed to fetch");
    if (pathname === "/api/auth/session") return json({ user });
    if (pathname === "/api/auth/sign-out") return json({});
    if (pathname === "/api/frontend/activation") return json({ revision: 1, user, plugins: [], suspended: [] });
    if (pathname === "/api/plugins" && world.broken) return json({ error: { message: "The plugins could not be read." } }, 500);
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
      if (world.refusesGrants) return json({ error: { message: "The permission could not be stored." } }, 500);
      const entry = world.plugins.find(({ pluginId }) => pathname.includes(`/${pluginId}/`))!;
      const { access } = JSON.parse(String(init?.body)) as { access: string[] };
      entry.userGrants = method === "POST" ? [...entry.userGrants, ...access] : entry.userGrants.filter((name) => !access.includes(name));
      return json({ granted: entry.userGrants });
    }
    return json({ error: { message: `No ${method} ${pathname}` } }, 404);
  };
  return { world, answer, settingsOf };
}

let controller = fakeController();
/** Tells the open window about a change on the Controller. */
let announce = (_topic: string): void => {};
const globals = [
  stubGlobal("fetch", (input: unknown, init?: RequestInit) => controller.answer(input, init)),
  stubGlobal("WebSocket", class {
    addEventListener(type: string, listener: (event: { data: string }) => void) {
      if (type === "message") announce = (topic) => listener({ data: JSON.stringify({ type: "event", event: { topic } }) });
    }
    send() {}
    close() {}
  }),
];
afterAll(() => globals.forEach((stubbed) => stubbed[Symbol.dispose]()));
const activation = getKiroshiActivation();

/** Signs Ana in and opens the window on a thread, with a message that is not sent. */
async function openWindow(change: (world: ReturnType<typeof fakeController>["world"]) => void = () => {}, path = "/") {
  await page.viewport(1280, 900);
  controller = fakeController();
  change(controller.world);
  await activation.start();
  expect(await activation.setSession("a-session")).toBe(true);
  return showWindow(path);
}

/** The window alone, as when T3 Code starts again. */
function showWindow(path = "/") {
  const root = createRootRoute({
    component: () => (
      <div className="bg-background text-foreground">
        <textarea aria-label="Message" />
        <KiroshiSidebarLine />
        <KiroshiSetupDialog />
        <Outlet />
      </div>
    ),
  });
  const routes = ["/settings/plugins", "/settings/plugins/$pluginId"].map((route) => createRoute({ getParentRoute: () => root, path: route, component: KiroshiPluginsSettingsPage }));
  const thread = createRoute({ getParentRoute: () => root, path: "/" });
  const router = createRouter({ routeTree: root.addChildren([...routes, thread]), history: createMemoryHistory({ initialEntries: [path] }), disableGlobalCatchBoundary: true });
  return render(<RouterProvider router={router as never} />, { router: false }).then((screen) => Object.assign(screen, { go: (to: string) => router.navigate({ to: to as "/" }) }));
}

afterEach(async () => {
  controller.world.down = false;
  await activation.signOut();
  localStorage.removeItem(ASKED_SETUPS_STORAGE_KEY);
});

const question = () => page.getByRole("alertdialog");
const FORM = `/settings/plugins/${ID}`;
const finish = () => page.getByRole("button", { name: "Allow and finish" });
const field = (key: string, within = "setup") => document.querySelector(`[data-kiroshi-${within}] [data-kiroshi-setting="${key}"]`)!;

it("asks a new person, takes their details and permissions in one form, and is done", async () => {
  await using screen = await openWindow();
  await expect.element(question()).toHaveAccessibleName("Your team uses Git Identity");
  await expect.element(question()).toHaveAccessibleDescription("What Git Identity does. It needs your permission and these details from you: Name, Default email and SSH public key. This takes about a minute.");
  await expect.element(question().getByRole("button", { name: "Set it up" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  await expect.element(screen.getByRole("heading", { name: "Git Identity", exact: true })).toHaveFocus();
  // The required settings come first, whatever order the plugin declares.
  await expect.element(screen.getByText("Kiroshi keeps these for you, so they are there on every computer you sign in from.")).toBeVisible();
  const titles = [...document.querySelectorAll("[data-kiroshi-setup] [data-kiroshi-setting] h3")].map((title) => title.textContent);
  expect(titles).toEqual(["Name", "Default email", "SSH public key", "Email for specific owners or hosts (optional)", "Sign commits (optional)"]);
  await expect.element(screen.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Ana Lee");
  expect(field("name").textContent).toContain("From your sign-in.");
  await expect.element(screen.getByText("Required by your team")).toBeVisible();
  expect(screen.getByRole("switch", { name: "Use Git Identity" }).elements()).toHaveLength(0);
  await expect.element(screen.getByText("Git Identity will be able to")).toBeVisible();

  // Nothing is saved or allowed while a detail is missing, and the person goes on at that one.
  await finish().click();
  const key = screen.getByRole("textbox", { name: "SSH public key" });
  await expect.element(key).toHaveFocus();
  expect(field("sshPublicKey").textContent).toContain("Your team needs this.");
  expect(controller.world.requests).toEqual([]);

  await key.fill("my key");
  await finish().click();
  await expect.element(screen.getByText("This does not have the form it needs. Paste the public key.")).toBeVisible();
  await expect.element(key).toHaveFocus();
  expect(controller.world.plugins[0]!.userGrants).toEqual([]);

  await page.viewport(1280, 400);
  await key.fill(`  ${KEY}\n`);
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  // The page goes back to its start, where it says so.
  await expect.element(screen.getByText("Git Identity is set up")).toBeInViewport({ ratio: 1 });
  expect(controller.settingsOf(ID)).toEqual({ name: "Ana Lee", defaultEmail: "ana@example.com", sshPublicKey: KEY });
  expect(controller.world.plugins[0]!.userGrants).toEqual(["config.read"]);
  expect(controller.world.requests.slice(-2)).toEqual(["PUT personal", "POST grants"]);
  expect(controller.world.revision).toBe(2);
  await expect.element(screen.getByRole("heading", { name: "Git Identity", exact: true })).toHaveFocus();
  expect(document.querySelector("[data-kiroshi-sidebar-line]")).toBeNull();
  // A detail that the team requires can be changed, and is not lost with one press.
  expect(field("name", "settings-of").textContent).toContain("Changed by you");
  expect(screen.getByRole("button", { name: "Undo my change: Name" }).elements()).toHaveLength(0);
  await screen.go("/");
  await expect.element(question()).not.toBeInTheDocument();
});

it("asks once on this computer, and again when the owner requires more, with the open thread and the message as they were", async () => {
  {
    await using screen = await openWindow((world) => (world.required = {}));
    const message = screen.getByRole("textbox", { name: "Message" });
    await message.fill("Make the front page faster");
    controller.world.required = { [ID]: { settings: ["name"], first: false } };
    announce("configuration");
    await expect.element(question()).toBeVisible();
    await question().getByRole("button", { name: "Later" }).click();
    await expect.element(question()).not.toBeInTheDocument();
    await expect.element(message).toHaveValue("Make the front page faster");
    await expect.element(screen.getByText("Set up Git Identity")).toBeVisible();
  }
  await using screen = await showWindow();
  await expect.element(screen.getByText("Set up Git Identity")).toBeVisible();
  await expect.element(question()).not.toBeInTheDocument();
  controller.world.required = { [ID]: { settings: ["name", "sshPublicKey"], first: false } };
  announce("configuration");
  await expect.element(question()).toHaveAccessibleDescription(/Name and SSH public key/u);
  await userEvent.keyboard("{Escape}");
  await expect.element(question()).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Set it up" }).click();
  await expect.element(finish()).toBeVisible();
});

it("asks about one plugin after another, and not while the person looks at the plugins", async () => {
  await using screen = await openWindow((world) => (world.required["branch-names"] = { settings: ["prefix"], first: false }));
  await expect.element(question()).toHaveAccessibleName("Your team uses Branch Names");
  await question().getByRole("button", { name: "Set it up" }).click();
  await expect.element(screen.getByRole("heading", { name: "Branch Names" })).toBeVisible();
  await expect.element(question()).not.toBeInTheDocument();
  await screen.getByRole("link", { name: "Not now" }).click();
  const rows = () => [...document.querySelectorAll("[data-kiroshi-plugin]")].map((row) => [row.querySelector("h3")!.textContent, row.querySelector("p")!.textContent, row.querySelector("a")!.textContent]);
  await vi.waitFor(() => expect(rows()).toEqual([["Branch Names", "Your team requires this. It needs a few details from you.", "Set up"], ["Git Identity", "Your team requires this. It needs a few details from you.", "Set up"]]));
  await screen.go("/");
  await expect.element(question()).toHaveAccessibleName("Your team uses Git Identity");
});

it("approves nothing when a change is not saved, also when the details from before suit, and says when only the approval failed", async () => {
  await using screen = await openWindow((world) => {
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { name: "Ana Lee", defaultEmail: "ana@example.com", sshPublicKey: KEY } } } }];
    world.refuses = (layers) => (layers.at(-1)!.plugins[ID]!.settings!.name === "Ana" ? [{ code: "constraint_violation", layerName: "Personal", pluginId: ID, setting: "name", message: "Use your full name." }] : []);
  }, FORM);
  await screen.getByRole("textbox", { name: "Name", exact: true }).fill("Ana");
  await finish().click();
  await expect.element(screen.getByText("Not saved. Correct what is marked, then try again.")).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Name", exact: true })).toHaveFocus();
  // The try is over, so no permission is still on its way.
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-setup] [aria-disabled]")).toBeNull());
  expect(controller.world.requests).toEqual(["PUT personal"]);

  controller.world.refuses = () => [];
  controller.world.refusesGrants = true;
  await screen.getByRole("textbox", { name: "Name", exact: true }).fill("Ana Maria Lee");
  await finish().click();
  await expect.element(screen.getByText("The permission could not be stored.")).toBeVisible();
  expect(controller.settingsOf(ID)).toMatchObject({ name: "Ana Maria Lee", sshPublicKey: KEY });

  controller.world.refusesGrants = false;
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  expect(controller.world.revision).toBe(2);
});

it("says when another window saved first, and goes on with what that one saved", async () => {
  await using screen = await openWindow((world) => (world.required = { [ID]: { settings: ["name"], first: false } }), FORM);
  await expect.element(finish()).toBeEnabled();
  controller.world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { name: "Ana Rivera" } } } }];
  controller.world.revision += 1;
  await finish().click();
  await expect.element(screen.getByText(/changed in another window/u)).toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Ana Rivera");
  expect(controller.world.plugins[0]!.userGrants).toEqual([]);
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  expect(controller.settingsOf(ID)).toMatchObject({ name: "Ana Rivera", defaultEmail: "ana@example.com" });
});

it("allows nothing while the Controller refuses a saved detail, although there is nothing to save", async () => {
  const own = () => controller.world.layers.at(-1)!.plugins[ID]!.settings!;
  await using screen = await openWindow((world) => {
    world.required = { [ID]: { settings: ["name"], first: false } };
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { name: "Ana Lee", defaultEmail: "ana@example.com" } } } }];
  }, FORM);
  await expect.element(finish()).toBeEnabled();
  // The owner asks for shorter names, and this window has not heard of it.
  controller.world.refuses = (layers) => (String(layers.at(-1)!.plugins[ID]!.settings!.name).length > 5 ? [{ code: "invalid_setting_value", layerName: "Personal", pluginId: ID, setting: "name", message: `Setting "name" on "${ID}" from layer "Personal" must be at most 5 characters.` }] : []);
  await finish().click();
  await expect.element(screen.getByText("This must be at most 5 characters.")).toBeVisible();
  await expect.element(screen.getByText(/^This is not finished yet\./u)).toBeVisible();
  const name = screen.getByRole("textbox", { name: "Name", exact: true });
  await expect.element(name).toHaveFocus();
  expect(controller.world.requests).toEqual([]);
  await name.fill("Ana");
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  expect(own().name).toBe("Ana");
  expect(controller.world.requests).toEqual(["PUT personal", "POST grants"]);
});

it("allows nothing when the owner asks for more while the details are saved, and asks for that", async () => {
  await using screen = await openWindow((world) => (world.required = { [ID]: { settings: ["name"], first: false } }), FORM);
  await expect.element(finish()).toBeEnabled();
  controller.world.after["PUT personal"] = () => {
    controller.world.required = { [ID]: { settings: ["name", "sshPublicKey"], first: false } };
    // The window hears of it while it reads the answer to its save.
    setTimeout(() => announce("configuration"));
  };
  await finish().click();
  await expect.element(screen.getByText(/^This is not finished yet\./u)).toBeVisible();
  const key = screen.getByRole("textbox", { name: "SSH public key" });
  await expect.element(key).toHaveFocus();
  expect(field("sshPublicKey").textContent).toContain("Your team needs this.");
  expect(controller.world.requests).toEqual(["PUT personal"]);
  controller.world.after = {};
  await key.fill(KEY);
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
});

it("is not finished before the Controller says so, also after the person allowed the plugin", async () => {
  await using screen = await openWindow((world) => (world.required = { [ID]: { settings: ["name"], first: false } }), FORM);
  await expect.element(finish()).toBeEnabled();
  controller.world.after["POST grants"] = () => (controller.world.required = { [ID]: { settings: ["name", "sshPublicKey"], first: false } });
  await finish().click();
  await expect.element(screen.getByText(/^This is not finished yet\./u)).toBeVisible();
  expect(screen.getByText("Git Identity is set up").elements()).toHaveLength(0);
  await screen.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  // Nothing is left to allow.
  await screen.getByRole("button", { name: "Finish", exact: true }).click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
});

it("allows nothing when it cannot check what is missing", async () => {
  await using screen = await openWindow((world) => (world.required = { [ID]: { settings: ["name"], first: false } }), FORM);
  await expect.element(finish()).toBeEnabled();
  controller.world.after["PUT personal"] = () => (controller.world.broken = true);
  await finish().click();
  await expect.element(screen.getByText("Kiroshi could not check whether anything is still missing. Try again.")).toBeVisible();
  expect(controller.world.requests).toEqual(["PUT personal"]);
  controller.world.broken = false;
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
});

it("closes the question in every window of this computer once one of them has the answer", async () => {
  await using screen = await openWindow();
  await expect.element(question()).toBeVisible();
  // Another document of the same origin, as a second window is. The browser itself tells this one what it stored.
  const other = document.body.appendChild(document.createElement("iframe"));
  const asked = JSON.stringify({ [JSON.stringify([CONTROLLER, "ana", ID])]: ["name", "defaultEmail", "sshPublicKey", "config.read"] });
  other.contentWindow!.localStorage.setItem(ASKED_SETUPS_STORAGE_KEY, asked);
  await expect.element(question()).not.toBeInTheDocument();
  await expect.element(screen.getByText("Set up Git Identity")).toBeVisible();
  // It asks again for more, as in one window.
  controller.world.required[ID] = { settings: ["name", "defaultEmail", "sshPublicKey", "signCommits"], first: false };
  announce("configuration");
  await expect.element(question()).toBeVisible();
  other.remove();
});

it("repairs settings that conflict with the team's, also of another plugin, in the same revision", async () => {
  await using screen = await openWindow((world) => {
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { sshPublicKey: "old key" } }, "branch-names": { enabled: true, settings: { prefix: "a much too long prefix" } } } }];
    world.refuses = (layers) => (String(layers.at(-1)?.plugins["branch-names"]?.settings?.prefix ?? "").length > 10 ? [{ code: "invalid_setting_value", layerName: "Personal", pluginId: "branch-names", setting: "prefix", message: `Setting "prefix" on "branch-names" from layer "Personal" must be at most 10 characters.` }] : []);
  }, FORM);
  await expect.element(screen.getByText("Settings to repair")).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Branch Names" })).toBeVisible();
  await expect.element(screen.getByText("This must be at most 10 characters.")).toBeVisible();
  // The form says what to repair, so the notice above it is not needed.
  expect(screen.getByText("Some of your settings are not in use").elements()).toHaveLength(0);
  await screen.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  await finish().click();
  await expect.element(screen.getByRole("textbox", { name: "Prefix" })).toHaveFocus();
  await screen.getByRole("textbox", { name: "Prefix" }).fill("ana/");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("textbox", { name: "Prefix" })).toHaveValue("ana/");
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  expect(controller.settingsOf("branch-names")).toEqual({ prefix: "ana/" });
  expect(controller.settingsOf(ID)).toMatchObject({ sshPublicKey: KEY, name: "Ana Lee" });
  expect(controller.world.revision).toBe(2);
});

it("does not leave out a row that is half filled, and takes an untouched switch as off", async () => {
  await using screen = await openWindow((world) => (world.required = { [ID]: { settings: ["name", "signCommits"], first: false } }), FORM);
  await screen.getByRole("button", { name: "Add an entry to Email for specific owners or hosts" }).click();
  await screen.getByRole("textbox", { name: "Owner or host" }).fill("northwind");
  await finish().click();
  const email = screen.getByRole("textbox", { name: "Email", exact: true });
  await expect.element(email).toHaveFocus();
  expect(controller.world.requests).toEqual([]);
  await email.fill("ana@northwind.example");
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  expect(controller.settingsOf(ID)).toEqual({ name: "Ana Lee", defaultEmail: "ana@example.com", signCommits: false, emailOverrides: { northwind: "ana@northwind.example" } });
});

it("asks for a permission alone, and leads back to it when the person takes it back", async () => {
  await using screen = await openWindow((world) => (world.required = { [ID]: { settings: [], first: false } }));
  await expect.element(question()).toHaveAccessibleDescription("What Git Identity does. It waits until you allow what it wants to do.");
  await question().getByRole("button", { name: "Set it up" }).click();
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
  await screen.getByRole("button", { name: "Stop allowing" }).click();
  announce("availability");
  await expect.element(finish()).toBeVisible();
  expect(screen.getByText("Git Identity is set up").elements()).toHaveLength(0);
  // The person did this themselves, so the line says it and no question comes.
  await screen.go("/");
  await expect.element(screen.getByText("Set up Git Identity")).toBeVisible();
  await expect.element(question()).not.toBeInTheDocument();
});

it("keeps what the person typed while the Controller does not answer", async () => {
  await using screen = await openWindow(undefined, FORM);
  await screen.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  controller.world.down = true;
  await finish().click();
  await expect.element(screen.getByText("Kiroshi does not answer")).toBeVisible();
  await expect.element(finish()).toBeDisabled();
  controller.world.down = false;
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(finish()).toBeEnabled();
  await expect.element(screen.getByRole("textbox", { name: "SSH public key" })).toHaveValue(KEY);
  await finish().click();
  await expect.element(screen.getByText("Git Identity is set up")).toBeVisible();
});
