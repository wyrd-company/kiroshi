// Settings → Plugins as a person uses it: the list, a page for each plugin, and the way between them, with
// Kiroshi's own runtime behind it and a made-up Controller. It runs with upstream's browser suite.
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useLocation } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { afterAll, afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// Without this, the stock settings scope keeps looking for a T3 Code server.
vi.mock(import("../../state/environments"), async (original) => ({ ...(await original()), useEnvironments: (() => ({ environments: [] })) as never }));

import "../../index.css";
import { SettingsBreadcrumb } from "../../components/settings/SettingsBreadcrumb";
import { SettingsSidebarNav } from "../../components/settings/SettingsSidebarNav";
import { SidebarProvider } from "../../components/ui/sidebar";
import { render, stubGlobal } from "../../../test/render";
import type { FieldContext } from "../frontend-extensions/index.ts";
import { getKiroshiActivation, KIROSHI_HIDDEN_STORAGE_KEY } from "./activation.ts";
import { setKiroshiDefinitions } from "./registry-store.ts";
import { pluginSettings } from "./settings-parts.tsx";
import validation from "./settings-validation.fixture.json";
import { KiroshiPluginsNavItem, KiroshiPluginsSettingsPage } from "./settings-page.tsx";
import { KiroshiDetailsWidgets } from "./ThreadContributions.tsx";
import { SidebarFieldText, useObservedThreads, useSidebarFields } from "../sidebar/fields.tsx";

const CONTROLLER = "http://127.0.0.1:3780";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const server = (label: string, reason?: string, paired = true) => ({ target: { kind: "agent", agentId: `agent-${label}`, environmentId: `env-${label}`, label }, status: reason ? "inactive" : "active", ...(reason ? { reason } : {}), paired });
const onController = { target: { kind: "controller" }, status: "active", paired: true };

interface Installed {
  readonly pluginId: string;
  update?: { readonly version: string } | null;
  readonly [key: string]: unknown;
}

function team() {
  const plugin = (pluginId: string, title: string, { uses = [], places = [onController], settings = {} }: { uses?: string[]; places?: unknown[]; settings?: object } = {}) => ({
    pluginId, title, version: "1.2.0", packageName: `@northwind/${pluginId}`, hasFrontend: true, uses, trust: { revokedAt: null }, assignedTargets: places, configuration: { title, description: `What ${title} does.`, settings },
  });
  return [
    plugin("issue-links", "Issue Links", { places: [onController, server("build box", "agent_disconnected")] }),
    plugin("deploy-status", "Deploy Status", { uses: ["thread.read"] }),
    plugin("standup-notes", "Standup Notes", { uses: ["thread.read", "state.write", "thread.command"] }),
    plugin("host-monitor", "Host Monitor", { places: [server("build box", "agent_disconnected")] }),
    plugin("branch-names", "<b>Branch</b> Names", { settings: { prefix: { type: "string", title: "Prefix", description: "Starts every branch." } } }),
  ];
}

function fakeController({ owner = false, userId = "ana", plugins = team() as Installed[] } = {}) {
  const world = {
    plugins,
    off: new Set(["deploy-status"]),
    layers: [] as { id: string; name: string; plugins: Record<string, { enabled: boolean; settings?: Record<string, unknown> }> }[],
    conflicts: [] as unknown[],
    teamSettings: {} as Record<string, Record<string, unknown>>,
    locked: {} as Record<string, readonly string[]>,
    validate: (_layers: { plugins: Record<string, { settings?: Record<string, unknown> }> }[]): readonly unknown[] => [],
    /** Plugins with a bundle that this window loads from the page's own server. */
    bundles: {} as Record<string, string>,
    /** The servers of this window that wait to be connected. */
    waiting: [] as { environmentId: string; plugins: string[]; reason?: string }[],
    down: false,
    /** What the signed configuration says. Without an identity provider it says nothing. */
    signInRequired: true as boolean | undefined,
    revision: 1,
    requests: [] as string[],
    pluginAnswers: [] as string[],
    pluginError: false,
    holdPluginAnswer: undefined as (() => Promise<void>) | undefined,
  };
  const configuration = () => {
    const effective = Object.fromEntries(world.plugins.map(({ pluginId }) => [pluginId, { enabled: !world.off.has(pluginId), settings: {} as Record<string, unknown>, provenance: { enabled: null, settings: {} } }]));
    const basePlugins = Object.fromEntries(Object.entries(world.teamSettings).map(([id, settings]) => [id, { enabled: !world.off.has(id), settings }]));
    for (const [id, entry] of Object.entries(basePlugins)) Object.assign(effective[id]!, entry);
    for (const layer of world.layers) for (const [id, entry] of Object.entries(layer.plugins)) Object.assign(effective[id]!, { enabled: entry.enabled, settings: { ...effective[id]!.settings, ...entry.settings } });
    for (const [id, keys] of Object.entries(world.locked)) {
      for (const key of keys) {
        if (Object.hasOwn(world.teamSettings[id] ?? {}, key)) effective[id]!.settings[key] = world.teamSettings[id]![key];
        else delete effective[id]!.settings[key];
      }
    }
    return {
      base: { target: { revision: 1, layer: { id: "base", name: "Team base", plugins: basePlugins } }, latest: { locked: world.locked } },
      session: { latestBaseRevision: 1, rolledBack: false },
      personal: { revision: world.revision, layers: world.layers },
      schemas: Object.fromEntries(world.plugins.map(({ pluginId, configuration: declared }) => [pluginId, declared])),
      effective: { baseRevision: 1, personalRevision: world.revision, plugins: effective },
      conflicts: world.conflicts,
    };
  };
  const user = { userId, name: "Ana Lee", email: "ana@example.com", owner };
  const answer = async (input: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(input), CONTROLLER);
    const method = init?.method ?? "GET";
    if (method !== "GET") world.requests.push(`${method} ${pathname} ${String(init?.body)}`);
    if (pathname === "/kiroshi-config.json") return json({ kind: "kiroshi-service-configuration", version: 1, signInRequired: world.signInRequired, origin: CONTROLLER, apiUrl: `${CONTROLLER}/api/`, eventsUrl: "ws://127.0.0.1:3780/ws" });
    if (world.down) throw new TypeError("Failed to fetch");
    if (pathname === "/api/auth/session") return json({ user });
    if (pathname === "/api/auth/sign-out") return json({});
    if (pathname === "/api/frontend/activation") return json({ revision: 1, user, plugins: Object.entries(world.bundles).map(([pluginId, bundlePath]) => ({ pluginId, version: "1.2.0", integrity: "sha512", bundlePath, activeTargets: [onController.target] })), suspended: [], waitingServers: world.waiting });
    if (pathname === "/api/plugins/standup-notes/setup" && method === "POST") {
      const setup = { ready: false, problem: "Connect your calendar." };
      Object.assign(world.plugins[2]!, { setup });
      return json(setup);
    }
    if (pathname === "/api/plugins") {
      if (world.pluginError) return json({ error: { code: "internal", message: "Cannot read plugins" } }, 500);
      const plugins = owner ? world.plugins : world.plugins.map(({ update: _, ...plugin }) => plugin);
      world.pluginAnswers.push(JSON.stringify(plugins));
      const response = json({ plugins });
      await world.holdPluginAnswer?.();
      return response;
    }
    if (pathname === "/api/configuration/preview" || pathname === "/api/configuration/personal") {
      const { expectedRevision, layers } = JSON.parse(String(init?.body)) as { expectedRevision?: number; layers: typeof world.layers };
      const conflicts = world.validate(layers);
      if (pathname.endsWith("/preview")) return json({ conflicts });
      if (expectedRevision !== world.revision) return json({ error: { message: "Personal settings changed." } }, 409);
      if (conflicts.length > 0) return json({ error: { message: "The settings are not valid.", conflicts } }, 422);
      world.conflicts = [];
      world.layers = layers;
      world.revision += 1;
      return json({ configuration: configuration() });
    }
    if (pathname === "/api/configuration") return json(configuration());
    return json({ error: { message: `No ${method} ${pathname}` } }, 404);
  };
  return { world, answer };
}

/** Settings as the window frames it: the entry in the navigation, the breadcrumb and the page. */
function openSettings(path = "/settings/plugins", { beside = null, bare = false, searchNav = false }: { beside?: ReactNode; bare?: boolean; searchNav?: boolean } = {}) {
  const Frame = () => {
    const pathname = useLocation({ select: (location) => location.pathname });
    return (
      <SidebarProvider className="bg-background text-foreground">
        {searchNav ? <SettingsSidebarNav pathname={pathname} /> : (
          <nav aria-label="Settings sections" className="w-56" hidden={bare}>
            <KiroshiPluginsNavItem labelHidden={false} onOpen={() => undefined} />
          </nav>
        )}
        <main className={`flex min-w-0 flex-1 flex-col ${searchNav ? "" : "h-52"}`}>
          <SettingsBreadcrumb pathname={pathname} />
          <Outlet />
        </main>
        {beside}
      </SidebarProvider>
    );
  };
  const root = createRootRoute({ component: Frame });
  const routes = ["/settings/plugins", "/settings/plugins/$pluginId"].map((route) => createRoute({ getParentRoute: () => root, path: route, component: KiroshiPluginsSettingsPage }));
  const general = createRoute({ getParentRoute: () => root, path: "/settings/general" });
  const router = createRouter({ routeTree: root.addChildren([...routes, general]), history: createMemoryHistory({ initialEntries: [path] }), disableGlobalCatchBoundary: true });
  return render(<RouterProvider router={router as never} />, { router: false });
}

let controller = fakeController();
let receive: ((message: object) => void) | undefined;
let sent: { type: string; topic: string; subscriptionId: string }[] = [];
const globals = [
  stubGlobal("fetch", (input: unknown, init?: RequestInit) => controller.answer(input, init)),
  stubGlobal("WebSocket", class {
    constructor() { sent = []; }
    addEventListener(type: string, listener: (event: { data: string }) => void) {
      if (type === "message") receive = (message) => listener({ data: JSON.stringify(message) });
    }
    send(message: string) { sent.push(JSON.parse(message)); }
    close() {}
  }),
];

function connectPluginsTopic() {
  receive!({ type: "welcome", apiVersion: "1.3" });
  const subscription = sent.find(({ type, topic }) => type === "subscribe" && topic === "plugins");
  expect(subscription).toBeDefined();
  const { subscriptionId } = subscription!;
  receive!({ type: "subscribed", subscriptionId });
  return (change: string, pluginId: string) => receive!({ type: "event", subscriptionId, event: { topic: "plugins", change, pluginId } });
}
afterAll(() => globals.forEach((stubbed) => stubbed[Symbol.dispose]()));
// The runtime takes the window's fetch when it is made. It is one for the window, so each test signs in to it again.
const activation = getKiroshiActivation();

async function signIn(options?: Parameters<typeof fakeController>[0], bundles: Record<string, string> = {}) {
  await page.viewport(1280, 900);
  controller = fakeController(options);
  controller.world.bundles = bundles;
  await activation.start();
  expect(await activation.setSession("a-session")).toBe(true);
}

afterEach(async () => {
  controller.world.down = false;
  await activation.signOut();
});

it.each(["plugins", "kiroshi"])("opens the Plugins list from the %s search", async (query) => {
  await signIn();
  await using screen = await openSettings("/settings/general", { searchNav: true });
  const search = screen.getByRole("combobox", { name: "Search settings" });
  await search.fill(query);
  await screen.getByRole("option", { name: /^Plugins\s*Kiroshi$/ }).click();
  await expect.element(screen.getByRole("link", { name: "Settings: Issue Links" })).toBeVisible();
});

it("offers no sign-in without an identity provider", async () => {
  await signIn();
  controller.world.signInRequired = undefined;
  await activation.signOut();
  await activation.readConfiguration();
  await using screen = await openSettings();
  await expect.element(screen.getByText(/^Plugins need a Kiroshi service/u)).toBeVisible();
  expect(screen.getByRole("button", { name: "Sign in" }).elements()).toHaveLength(0);
  // As soon as the Controller has a provider, the page offers it.
  controller.world.signInRequired = true;
  await activation.readConfiguration();
  await expect.element(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
});

it("opens an installed plugin with the keyboard and shows its title as text", async () => {
  const example = team()[0]!;
  const title = "<b>Theme</b> Notes";
  await signIn({ plugins: [{ ...example, title, configuration: { ...example.configuration, title } }] });
  await using screen = await openSettings("/settings/general", { searchNav: true });
  const search = screen.getByRole("combobox", { name: "Search settings" });
  const plugin = screen.getByRole("option", { name: /<b>Theme<\/b> Notes/ });
  await search.fill(title);
  await expect.element(plugin).toBeVisible();
  expect(plugin.element().querySelector("b")).toBeNull();

  await search.fill("theme");
  const stock = screen.getByRole("option", { name: /^Themes\s*Appearance$/ });
  await expect.element(stock).toHaveAttribute("aria-selected", "true");

  await userEvent.keyboard("{ArrowUp}");
  await expect.element(plugin).toHaveAttribute("aria-selected", "true");
  await expect.element(search).toHaveAttribute("aria-activedescendant", plugin.element().id);
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(stock).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{ArrowUp}{Enter}");
  await expect.element(screen.getByRole("heading", { level: 1, name: title })).toBeVisible();
});

it("uses the package image in the list and on its page, with initials for absent and broken images", async () => {
  const plugins = team();
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#4080ff"/></svg>';
  Object.assign(plugins[0]!, { icon });
  Object.assign(plugins[1]!, { icon: "<svg>" });
  await signIn({ plugins });
  await using screen = await openSettings();
  const link = screen.getByRole("link", { name: "Settings: Issue Links" });
  await expect.element(link).toBeVisible();
  const image = (parent: Element) => parent.querySelector("img")?.naturalWidth;
  await expect.poll(() => image(link.element())).toBeGreaterThan(0);
  await expect.poll(() => screen.container.querySelector('[data-kiroshi-plugin="deploy-status"] span')?.textContent).toBe("D");
  expect(screen.container.querySelector('[data-kiroshi-plugin="host-monitor"] span')?.textContent).toBe("H");
  await link.click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Issue Links" })).toBeVisible();
  await expect.poll(() => image(screen.container.querySelector("[data-kiroshi-plugin-page]")!)).toBeGreaterThan(0);
});

const listed = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-kiroshi-plugin]")].map((row) => [row.querySelector("h3"), row.querySelector("p"), row.querySelector("[data-kiroshi-status]")].map((part) => part?.textContent).concat(row.getAttribute("aria-label")?.split(":")[0]));

it("shows problems in the list and describes uses without asking for approval", async () => {
  await signIn();
  await using screen = await openSettings();
  await expect.element(screen.getByRole("heading", { name: "Standup Notes" })).toBeVisible();
  expect(listed(screen.container)).toEqual([
    // A name is text that somebody else wrote.
    ["<b>Branch</b> Names", "What <b>Branch</b> Names does.", undefined, "Settings"],
    ["Deploy Status", "What Deploy Status does.", "Off", "Settings"],
    ["Host Monitor", "Runs on build box, which cannot be reached. It comes back by itself.", "Offline", "Settings"],
    ["Issue Links", "Not on build box, which is offline.", undefined, "Settings"],
    ["Standup Notes", "What Standup Notes does.", undefined, "Settings"],
  ]);
  await screen.getByRole("link", { name: "Settings: Standup Notes" }).click();
  const heading = screen.getByRole("heading", { level: 1, name: "Standup Notes" });
  await expect.element(heading).toHaveFocus();
  await expect.element(screen.getByRole("navigation", { name: "Settings breadcrumb" })).toHaveTextContent("Settings/Plugins/Standup Notes");
  await expect.element(screen.getByText("Read the thread it runs in")).toBeVisible();
  await expect.element(screen.getByText("Keep data for threads, the team or each person")).toBeVisible();
  expect(screen.getByRole("button", { name: /allow/i }).elements()).toHaveLength(0);
  await screen.getByRole("link", { name: "Plugins" }).click();
  const back = screen.getByRole("link", { name: "Settings: Standup Notes" });
  await expect.element(back).toHaveFocus();
  expect(listed(screen.container).at(-1)).toEqual(["Standup Notes", "What Standup Notes does.", undefined, "Settings"]);
});

it("says which server a plugin waits for, why it is not connected and what helps, without a button for it", async () => {
  await signIn({ plugins: [{ ...team()[3]!, assignedTargets: [] }] as unknown as Installed[] });
  controller.world.waiting = [{ environmentId: "env-studio", plugins: ["host-monitor"], reason: "ended" }];
  activation.setServers([{ environmentId: "env-studio", label: "studio", connected: true }], () => Promise.reject(new Error("not asked")));
  await vi.waitFor(() => expect(activation.getState().serverConnections).toHaveLength(1));
  await using screen = await openSettings();
  await expect.element(screen.getByText("Kiroshi's connection to studio was ended.")).toBeVisible();
  expect(listed(screen.container)).toEqual([["Host Monitor", "Kiroshi's connection to studio was ended.", "Not connected", "Settings"]]);
  await screen.getByRole("link", { name: "Settings: Host Monitor" }).click();
  const notice = screen.container.querySelector("[data-kiroshi-plugin-notice]")!;
  expect(notice.textContent).toContain("Kiroshi's connection to studio was ended. Turn this plugin off and on again to connect it.");
  expect(notice.querySelector("button")).toBeNull();
  expect(screen.container.querySelector(`[data-kiroshi-target='["server","env-studio"]']`)?.textContent).toBe("Runs on studioNot connectedTurn this plugin off and on again to connect it.");
  activation.setServers([], () => Promise.reject(new Error("not asked")));
});

it("keeps an address in a package's own text off the controls beside it", async () => {
  const address = `https://docs.northwind.example.com/${"plugins-and-extensions-".repeat(8)}`;
  const plugins = team() as Installed[];
  const declared = plugins[4]!.configuration as { description: string; settings: { prefix: { description: string } } };
  declared.description = `See ${address}`;
  declared.settings.prefix.description = `Explained at ${address}`;
  await signIn({ plugins });
  await page.viewport(420, 860);
  /** Whether the text of an element ends before a control starts, or stands above it. */
  const clear = (text: Element, control: Element) => {
    const range = document.createRange();
    range.selectNodeContents(text);
    const [a, b] = [range.getBoundingClientRect(), control.getBoundingClientRect()];
    return a.right <= b.left || a.bottom <= b.top;
  };
  {
    await using screen = await openSettings("/settings/plugins", { bare: true });
    const open = screen.getByRole("link", { name: "Settings: <b>Branch</b> Names" });
    await expect.element(open).toBeVisible();
    expect(clear(screen.container.querySelector('[data-kiroshi-plugin="branch-names"] p')!, open.element().querySelector("svg")!)).toBe(true);
  }
  await page.viewport(1280, 900);
  await using screen = await openSettings("/settings/plugins/branch-names", { bare: true });
  const input = screen.getByRole("textbox", { name: "Prefix" });
  await expect.element(input).toBeVisible();
  expect(clear(screen.container.querySelector('[data-kiroshi-setting="prefix"] p')!, input.element())).toBe(true);
  const box = screen.container.querySelector("[data-settings-page-scroll]")!;
  expect(box.scrollWidth).toBe(box.clientWidth);
});

it("turns a plugin on and off without another decision", async () => {
  await signIn();
  await using screen = await openSettings("/settings/plugins/deploy-status");
  const toggle = screen.getByRole("switch", { name: "Use Deploy Status" });
  await expect.element(toggle).not.toBeChecked();
  expect(screen.getByText("Where it shows").elements()).toHaveLength(0);
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  expect(controller.world.requests.some((request) => request.includes("/grants"))).toBe(false);
});

it("shows a requirement even when the plugin needs no setup", async () => {
  await signIn();
  Object.assign(controller.world.plugins[0]!, { use: "required" });
  await using screen = await openSettings("/settings/plugins/issue-links");
  await expect.element(screen.getByText("Required by your team")).toBeVisible();
  expect(screen.getByRole("switch").elements()).toHaveLength(0);
});

it("says that a plugin's part in T3 Code did not load", async () => {
  await signIn({}, { "branch-names": "/there-is-no-such-bundle.mjs" });
  await using screen = await openSettings();
  await expect.element(screen.getByRole("heading", { name: "<b>Branch</b> Names" })).toBeVisible();
  expect(listed(screen.container)[0]).toEqual(["<b>Branch</b> Names", "Its part in T3 Code did not load. What it adds to this window is missing.", "Not loaded", "Settings"]);
  await screen.getByRole("link", { name: "Settings: <b>Branch</b> Names" }).click();
  await expect.element(screen.getByText("Its part in T3 Code did not load", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/What went wrong: .*there-is-no-such-bundle/u)).toBeVisible();
  // The Controller runs the rest of it.
  await expect.element(screen.getByText("Runs on Kiroshi Controller")).toBeVisible();
});

it("leaves a failed widget and field to the plugin's page, which tries again", async () => {
  await signIn();
  let broken = true;
  const mount = (text: string) => ({ element }: { element: HTMLElement }) => {
    if (broken) throw new Error("broken");
    element.textContent = text;
  };
  const row = { environmentId: "env-studio", id: "thread-1" };
  const observe = ({ threads, sink }: FieldContext) => {
    if (broken) sink.fail("No answer from the tracker.");
    else sink.set(threads.map((thread) => ({ thread, value: "ISSUE-7" })));
  };
  setKiroshiDefinitions([
    {
      source: "issue-links@1.2.0",
      definition: {
        pluginId: "issue-links",
        contractVersion: "1.0",
        contributions: [
          { point: "sidebar-widget", id: "recent", title: "Recent issues", mount: mount("Three recent issues") },
          { point: "thread-details-widget", id: "linked", title: "Linked issue", mount: mount("The linked issue") },
          { point: "thread-field", id: "issue", title: "Issue", valueType: "text", capabilities: ["display"], observe },
        ],
      },
    },
  ]);
  const Fields = () => {
    const fields = useSidebarFields();
    useObservedThreads(fields, () => ({ listed: [row], inScope: [row] }));
    return <SidebarFieldText field={fields.value(row)} />;
  };
  const beside = (
    <aside data-testid="outside-settings" className="self-start">
      <KiroshiDetailsWidgets thread={{ environmentId: "env-studio", threadId: "thread-1" } as never} projectId={null} isServerThread />
      <Fields />
    </aside>
  );
  await using screen = await openSettings("/settings/plugins", { beside });
  const outside = screen.getByTestId("outside-settings").element() as HTMLElement;
  await expect.element(screen.getByText("Linked issue and Issue do not work in this window. Not on build box, which is offline.")).toBeVisible();
  // Nothing of them is left, not even an empty box.
  expect([outside.innerText.trim(), outside.offsetHeight]).toEqual(["", 0]);

  await screen.getByRole("link", { name: "Settings: Issue Links" }).click();
  const stopped = screen.container.querySelector<HTMLElement>("[data-kiroshi-stopped-parts]")!;
  expect([...stopped.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Linked issue: The plugin stopped working.", "Issue: No answer from the tracker."]);
  broken = false;
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByText("Some of what it adds to T3 Code does not work")).not.toBeInTheDocument();
  expect(screen.getByText("Three recent issues").elements()).toHaveLength(0);
  expect(screen.getByRole("switch", { name: "Recent issues" }).elements()).toHaveLength(0);
  await expect.element(screen.getByRole("switch", { name: "Issue", exact: true })).toBeChecked();
  await expect.element(screen.getByText("The linked issue")).toBeVisible();
  await expect.element(screen.getByText("Issue ISSUE-7")).toBeVisible();
});

it("names the server an offline plugin waits for, and its settings still save", async () => {
  await signIn();
  await using screen = await openSettings("/settings/plugins/host-monitor");
  await expect.element(screen.getByText("Waiting for build box")).toBeVisible();
  await expect.element(screen.getByText("Runs on build box")).toBeVisible();
  await expect.element(screen.getByText("Version 1.2.0, by northwind")).toBeVisible();
  await screen.getByRole("switch", { name: "Use Host Monitor" }).click();
  await expect.element(screen.getByText("Waiting for build box")).not.toBeInTheDocument();
  expect(controller.world.layers[0]!.plugins["host-monitor"]!.enabled).toBe(false);
});

it("opens a page at its top, also from the end of a long list", async () => {
  await signIn();
  await using screen = await openSettings();
  const last = screen.getByRole("link", { name: "Settings: Issue Links" });
  await expect.element(last).toBeVisible();
  const scrolled = () => screen.container.querySelector("[data-settings-page-scroll]")!.scrollTop;
  last.element().scrollIntoView();
  expect(scrolled()).toBeGreaterThan(0);
  await last.click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Issue Links" })).toHaveFocus();
  const box = screen.container.querySelector("[data-settings-page-scroll]")!;
  expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
  expect(scrolled()).toBe(0);
  await screen.getByRole("link", { name: "Plugins" }).click();
  await expect.element(last).toHaveFocus();
});

it("says who chose a setting and undoes a change", async () => {
  await signIn();
  await using screen = await openSettings("/settings/plugins/branch-names");
  await screen.getByRole("textbox", { name: "Prefix" }).fill("ana/");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Changed by you", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Undo my change: Prefix" }).click();
  await expect.element(screen.getByText("Changed by you", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("textbox", { name: "Prefix" })).toHaveValue("");
  // The focus stays on the setting whose button is gone.
  expect(document.activeElement?.getAttribute("data-kiroshi-setting")).toBe("prefix");

  await screen.getByRole("switch", { name: "Use <b>Branch</b> Names" }).click();
  await screen.getByRole("button", { name: "Reset <b>Branch</b> Names to team defaults" }).click();
  await expect.element(screen.getByRole("switch", { name: "Use <b>Branch</b> Names" })).toBeChecked();
  await expect.element(screen.getByRole("heading", { level: 1 })).toHaveFocus();
});

it("draws a plugin's own section on that plugin's page alone", async () => {
  await signIn();
  const mounted: unknown[] = [];
  const mount = ({ element, scope }: { element: HTMLElement; scope: { pluginId: string } }) => {
    mounted.push(scope.pluginId);
    element.textContent = "Drawn by the plugin";
  };
  const definition = { pluginId: "issue-links", contractVersion: "1.1", contributions: [{ point: "settings-section", id: "repositories", title: "Repositories", mount }] };
  setKiroshiDefinitions([{ source: "issue-links@1.2.0", definition }]);
  {
    await using screen = await openSettings("/settings/plugins/issue-links");
    await expect.element(screen.getByText("Drawn by the plugin")).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Repositories" })).toBeVisible();
    expect(mounted).toEqual(["issue-links"]);
  }
  await using screen = await openSettings("/settings/plugins/host-monitor");
  await expect.element(screen.getByText("Waiting for build box")).toBeVisible();
  await expect.element(screen.getByText("Drawn by the plugin")).not.toBeInTheDocument();
});

it("pauses the plugins and keeps their pages readable while the Controller does not answer", async () => {
  await signIn();
  await using screen = await openSettings();
  await expect.element(screen.getByRole("heading", { name: "Host Monitor" })).toBeVisible();
  controller.world.down = true;
  await activation.refresh();
  await expect.element(screen.getByText("Kiroshi does not answer")).toBeVisible();
  expect(listed(screen.container).map(([name, , state]) => [name, state])).toEqual([["<b>Branch</b> Names", "Paused"], ["Deploy Status", "Off"], ["Host Monitor", "Paused"], ["Issue Links", "Paused"], ["Standup Notes", "Paused"]]);
  await screen.getByRole("link", { name: "Settings: Standup Notes" }).click();
  await expect.element(screen.getByRole("switch", { name: "Use Standup Notes" })).toHaveAttribute("aria-disabled", "true");
  controller.world.down = false;
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByText("Kiroshi does not answer")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("switch", { name: "Use Standup Notes" })).not.toHaveAttribute("aria-disabled", "true");
});

it("leads to the settings that need a repair, and saves them", async () => {
  await signIn();
  controller.world.layers = [{ id: "personal", name: "Personal", plugins: { "branch-names": { enabled: true, settings: { prefix: "a much too long prefix" } } } }];
  controller.world.conflicts = [{ code: "invalid_setting_value", layerName: "Personal", pluginId: "branch-names", setting: "prefix", message: "At most 10 characters." }];
  await using screen = await openSettings();
  await expect.element(screen.getByText("Some of your settings are not in use")).toBeVisible();
  expect(listed(screen.container)[0]).toEqual(["<b>Branch</b> Names", "Some of your settings for it are not in use.", undefined, "Review"]);
  await screen.getByRole("link", { name: "<b>Branch</b> Names", exact: true }).click();
  await expect.element(screen.getByText("At most 10 characters.")).toBeVisible();
  await screen.getByRole("textbox", { name: "Prefix" }).fill("ana/");
  await userEvent.keyboard("{Enter}");
  await screen.getByRole("button", { name: "Save changes" }).click();
  await expect.element(screen.getByText("Some of your settings are not in use")).not.toBeInTheDocument();
  expect(controller.world.layers[0]!.plugins["branch-names"]!.settings).toEqual({ prefix: "ana/" });
});

it("says that an owner stopped a plugin, and does not ask to allow it again", async () => {
  await signIn();
  Object.assign(controller.world.plugins[0]!, { trust: { revokedAt: "2026-01-01T00:00:00Z" }, assignedTargets: [{ ...onController, status: "inactive", reason: "reconciling" }] });
  await using screen = await openSettings("/settings/plugins/issue-links");
  await expect.element(screen.getByText(/no longer trusts this version/u)).toBeVisible();
  await expect.element(screen.getByText("Stopped")).toBeVisible();
  await expect.element(screen.getByText("Installing")).not.toBeInTheDocument();
});

it.each(["dark", "light"])("keeps old and initially hidden widgets off until switched on in %s", async (theme) => {
  document.documentElement.classList.toggle("dark", theme === "dark");
  const userId = `reader-${theme}`;
  localStorage.setItem(KIROSHI_HIDDEN_STORAGE_KEY, JSON.stringify({
    v: 1, byAccount: { [CONTROLLER]: { [userId]: ["issue-links/linked"] } },
  }));
  await signIn({ userId });
  const mount = vi.fn(({ element }: { element: HTMLElement }) => void element.append("Issue 42"));
  const register = () => setKiroshiDefinitions([{ source: "issue-links", definition: {
    pluginId: "issue-links", contractVersion: "1.4", contributions: [
      { point: "thread-details-widget", id: "linked", title: "Linked issue", mount },
      { point: "thread-details-widget", id: "review", title: "Reviewer", startsHidden: true, mount },
    ],
  } }]);
  register();
  const details = <KiroshiDetailsWidgets thread={{ environmentId: "env-studio", threadId: "thread-1" } as never} projectId={null} isServerThread />;
  await using screen = await openSettings("/settings/plugins/issue-links", { beside: details, searchNav: true });
  const linked = screen.getByRole("switch", { name: "Linked issue" });
  const review = screen.getByRole("switch", { name: "Reviewer" });
  await expect.element(linked).not.toBeChecked();
  await expect.element(review).not.toBeChecked();
  expect(mount).not.toHaveBeenCalled();
  const picture = async (state: string) => {
    if (!import.meta.env.VITE_KIROSHI_PICTURES) return;
    const section = linked.element().closest("section")!;
    const plugin = screen.container.querySelector("[data-kiroshi-plugin-page]")!.parentElement!;
    plugin.setAttribute("data-testid", "plugin-page");
    await page.getByTestId("plugin-page").screenshot({ path: `./pictures/page-${state}-${theme}.png` });
    section.setAttribute("data-testid", "places");
    await page.getByTestId("places").screenshot({ path: `./pictures/${state}-${theme}.png` });
  };
  await picture("before");
  await linked.click();
  await expect.element(screen.getByText("Issue 42")).toBeVisible();
  await review.click();
  await expect.element(review).toBeChecked();
  await picture("after");
  await activation.signOut();
  await signIn({ userId });
  register();
  await expect.element(linked).toBeChecked();
  await expect.element(review).toBeChecked();
  await linked.click();
  await review.click();
  await expect.element(screen.getByText("Issue 42")).not.toBeInTheDocument();
  document.documentElement.classList.remove("dark");
});

it("sends owners to the Controller's page, and tells everybody else who adds plugins", async () => {
  await signIn({ owner: true, plugins: [] });
  {
    await using screen = await openSettings();
    await expect.element(screen.getByText("No plugins yet")).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Add plugin" })).toHaveAttribute("href", `${CONTROLLER}/controller/plugins/add`);
    await expect.element(screen.getByRole("link", { name: "Manage plugins" })).toHaveAttribute("href", `${CONTROLLER}/controller`);
  }
  await activation.signOut();
  await signIn({ plugins: [] });
  await using screen = await openSettings();
  await expect.element(screen.getByText("Plugins show up here once a service owner adds them.")).toBeVisible();
  expect(screen.getByRole("link").elements()).toHaveLength(0);
});

it("shows owners new versions in the list and plugin page, and clears them on a plugins event", async () => {
  const plugins: Installed[] = team();
  await signIn({ owner: true, plugins });
  await using screen = await openSettings();
  await expect.element(screen.getByRole("heading", { name: "Issue Links" })).toBeVisible();

  // The Controller found a version between the first GET and the subscription acknowledgement.
  const branchNames = plugins.find(({ pluginId }) => pluginId === "branch-names")!;
  branchNames.update = { version: "1.3.0" };
  const change = connectPluginsTopic();
  const update = screen.getByText("Update to 1.3.0", { exact: true });
  await expect.element(update).toBeVisible();
  expect(update.element().closest("[data-kiroshi-plugin]")?.getAttribute("data-kiroshi-plugin")).toBe("branch-names");
  expect(screen.container.textContent?.match(/1\.3\.0/g)).toHaveLength(1);
  expect(screen.getByRole("link", { name: /Review update/ }).elements()).toHaveLength(0);

  const issueLinks = plugins[0]!;
  issueLinks.update = { version: "1.3.0" };
  change("update_changed", issueLinks.pluginId);
  await vi.waitFor(() => expect(update.elements()).toHaveLength(2));

  await screen.getByRole("link", { name: "Settings: Issue Links" }).click();
  await expect.element(screen.getByText("1.3.0 is available.", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Review update", exact: true })).toHaveAttribute("href", `${CONTROLLER}/controller/plugins/issue-links/update`);
  Object.assign(issueLinks, { version: "1.3.0", update: null });
  branchNames.update = null;
  change("updated", issueLinks.pluginId);
  await expect.element(screen.getByText("Version 1.3.0, by northwind")).toBeVisible();
  await screen.getByRole("link", { name: "Plugins" }).click();
  await expect.element(screen.getByRole("heading", { name: "Issue Links" })).toBeVisible();
  expect(update.elements()).toHaveLength(0);
  await expect.element(screen.getByRole("link", { name: /Review updates?/ })).not.toBeInTheDocument();
});

it("drops an update notice if the plugin list cannot be read and shows new results when it answers again", async () => {
  const plugins: Installed[] = team();
  plugins[0]!.update = { version: "1.3.0" };
  await signIn({ owner: true, plugins });
  await using screen = await openSettings("/settings/plugins");
  const title = screen.getByText("Update to 1.3.0");
  await expect.element(title).toBeVisible();
  const change = connectPluginsTopic();

  controller.world.pluginError = true;
  change("updated", plugins[0]!.pluginId);
  await expect.element(title).not.toBeInTheDocument();
  await expect.element(screen.getByText("Cannot read plugins")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Review update" })).not.toBeInTheDocument();

  controller.world.pluginError = false;
  plugins[0]!.update = { version: "1.4.0" };
  change("update_changed", plugins[0]!.pluginId);
  await expect.element(screen.getByText("Update to 1.4.0")).toBeVisible();
});

it("discards a late update answer from the owner's session after the window changes account", async () => {
  const plugins: Installed[] = team();
  plugins[0]!.update = { version: "1.3.0" };
  await signIn({ owner: true, plugins });
  await using screen = await openSettings();
  await expect.element(screen.getByRole("heading", { name: "Issue Links" })).toBeVisible();
  await expect.element(screen.getByText("Update to 1.3.0")).toBeVisible();

  const held = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  controller.world.holdPluginAnswer = () => {
    requested.resolve();
    return held.promise;
  };
  plugins[0]!.update = { version: "1.4.0" };
  const reload = pluginSettings().reload();
  await requested.promise;

  await activation.signOut();
  await expect.element(screen.getByText("Sign in to use plugins")).toBeVisible();
  expect(screen.getByText(/Update to /).elements()).toHaveLength(0);
  await signIn({ userId: "ben", plugins });
  await expect.element(screen.getByRole("heading", { name: "Issue Links" })).toBeVisible();
  held.resolve();
  await reload;

  expect(pluginSettings().getState().plugins.map(({ update }) => update)).toEqual(plugins.map(() => undefined));
  expect(screen.getByText(/Update to /).elements()).toHaveLength(0);
  await expect.element(screen.getByRole("link", { name: "Review update" })).not.toBeInTheDocument();
});

const IDENTITY = "commit-identity";
const IDENTITY_PATH = `/settings/plugins/${IDENTITY}`;
const KEY_HINT = "Paste the public key from the file that ends in .pub.";
const identity = {
  pluginId: IDENTITY,
  version: "1.0.0",
  packageName: "@northwind/commit-identity",
  hasFrontend: false,
  uses: [],
  trust: { revokedAt: null },
  assignedTargets: [onController],
  configuration: {
    title: "Commit Identity",
    description: "Use your own details when you commit from a thread.",
    settings: {
      name: { type: "string", title: "Name", own: true, suggest: "account.name" },
      email: { type: "string", title: "Default email", own: true, suggest: "account.email", format: "email" },
      address: { type: "string", title: "Documentation address", format: "uri" },
      sshKey: { type: "string", title: "SSH public key", own: true, format: "multiline", pattern: "ssh-ed25519 \\S+( .*)?", patternHint: KEY_HINT },
      aliases: { type: "object", title: "Email overrides", entries: { key: { title: "Owner or host" }, value: { title: "Email", format: "email" } } },
      projects: { type: "array", title: "Projects", items: { type: "object", properties: {
        project: { type: "string", title: "Project" },
        retries: { type: "integer", title: "Retries" },
        contact: { type: "string", title: "Contact", format: "email" },
        verify: { type: "boolean", title: "Verify commits" },
        mode: { type: "string", title: "Mode", enum: ["Automatic", "Manual"] },
      } } },
      topics: { type: "array", title: "Topics", items: { type: "string" } },
      checks: { type: "array", title: "Checks", items: { type: "boolean" } },
      policy: { type: "boolean", title: "Always sign commits" },
      mode: { type: "string", title: "When to choose an identity", enum: ["On open", "Manually"] },
    },
  },
};

async function signInWithIdentity() {
  await signIn({ plugins: [identity] });
  controller.world.teamSettings = { [IDENTITY]: { policy: true, mode: "On open" } };
  controller.world.locked = { [IDENTITY]: ["policy"] };
  controller.world.layers = [{ id: "personal", name: "Personal", plugins: { [IDENTITY]: { enabled: true, settings: { policy: false, mode: "Manually" } } } }];
}

const identityValues = () => controller.world.layers.at(-1)?.plugins[IDENTITY]?.settings;
const writes = () => controller.world.requests.filter((request) => request.startsWith("PUT /api/configuration/personal"));

/** The contract test checks this fixture against the same evaluator the Controller uses. */
function useControllerRefusals() {
  controller.world.validate = (layers) => {
    const values = layers.at(-1)?.plugins[IDENTITY]?.settings ?? {};
    return Object.entries(validation.conflicts)
      .filter(([key, { value }]) => JSON.stringify(values[key]) === JSON.stringify(value))
      .map(([, { conflict }]) => conflict);
  };
}

it("names the switches of buttons in the message box and the cite window by their place", async () => {
  await signIn();
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>';
  const entry = (point: string, id: string, title: string) => ({ point, id, title, icon, mount() {} });
  const register = (...more: object[]) => setKiroshiDefinitions([{ source: "issue-links", definition: {
    pluginId: "issue-links", contractVersion: "1.4",
    contributions: [entry("composer-button", "write", "Quick Prompts"), entry("cite-button", "cite", "Quick Prompts"), { point: "thread-details-widget", id: "linked", title: "Linked issue", mount() {} }, ...more],
  } }] as never);
  register();
  await using screen = await openSettings("/settings/plugins/issue-links");
  const names = () => {
    const section = [...screen.container.querySelectorAll("section")].find((node) => node.querySelector("h2, h3")?.textContent === "Where it shows");
    return [...(section?.querySelectorAll("[role=switch]") ?? [])].map((node) => node.getAttribute("aria-label")).sort();
  };
  await vi.waitFor(() => expect(names()).toEqual(["Cite window", "Linked issue", "Message box"]));
  await screen.getByRole("switch", { name: "Message box" }).click();
  await expect.element(screen.getByRole("switch", { name: "Message box" })).not.toBeChecked();
  await expect.element(screen.getByRole("switch", { name: "Cite window" })).toBeChecked();
  register(entry("composer-button", "history", "Earlier prompts"));
  await vi.waitFor(() => expect(names()).toEqual(["Cite window", "Linked issue", "Message box: Earlier prompts", "Message box: Quick Prompts"]));
  const same = (point: string, more: object = {}) => ({ point, id: point, title: "Budget", mount() {}, ...more });
  register(same("thread-details-widget"), same("composer-below", { side: "left" }), same("thread-header"));
  await vi.waitFor(() => expect(names()).toEqual(["Below the message box: Budget", "Cite window", "Linked issue", "Message box", "Thread details: Budget", "Thread header: Budget"]));
  setKiroshiDefinitions([]);
});

it("switches the popup of a thread and the menu of a link on and off", async () => {
  await signIn();
  const visible = (id: string) => !getKiroshiActivation().getState().hiddenContributions.includes(`issue-links/${id}`);
  setKiroshiDefinitions([{ source: "issue-links", definition: { pluginId: "issue-links", contractVersion: "1.5", contributions: [
    { point: "thread-hover-widget", id: "hover", title: "Linked issue", mount() {} },
    { point: "link-menu", id: "link", title: "Linked issue", items: () => [] },
  ] } }]);
  await using screen = await openSettings("/settings/plugins/issue-links");
  for (const [name, id] of [["Thread hover popup: Linked issue", "hover"], ["Link menu: Linked issue", "link"]] as const) {
    const toggle = screen.getByRole("switch", { name, exact: true });
    await expect.element(toggle).toBeChecked();
    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    expect(visible(id)).toBe(false);
    if (import.meta.env.VITE_KIROSHI_PICTURES && id === "hover") {
      screen.container.querySelector("main")!.style.height = "100vh";
      for (const theme of ["dark", "light"]) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        await new Promise((resolve) => setTimeout(resolve, 400));
        await page.screenshot({ path: `./pictures/places-${theme}-settings.png` });
      }
    }
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    expect(visible(id)).toBe(true);
  }
  setKiroshiDefinitions([]);
});

it("shows account suggestions without storing them and saves them together only on request", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const name = screen.getByRole("textbox", { name: "Name", exact: true });
  await expect.element(name).toHaveValue("Ana Lee");
  await expect.element(screen.getByRole("textbox", { name: "Default email" })).toHaveValue("ana@example.com");
  await expect.element(screen.getByText("From your sign-in.").first()).toBeVisible();
  expect(writes()).toHaveLength(0);
  await name.fill("  Ana Rivera  ");
  await userEvent.tab();
  await expect.element(name).toHaveValue("Ana Rivera");
  expect(writes()).toHaveLength(0);
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(identityValues()).toMatchObject({ name: "Ana Rivera", email: "ana@example.com" }));
  expect(writes()).toHaveLength(1);
});

it("shows every setting of a required plugin, also when its check names only one", async () => {
  await signIn({ plugins: [{ ...identity, use: "required", setup: { ready: false, problem: { sshKey: "Add your key." } } }] });
  await using screen = await openSettings(IDENTITY_PATH);
  await expect.element(screen.getByRole("textbox", { name: "SSH public key" })).toBeVisible();
  const shown = [...screen.container.querySelectorAll("[data-kiroshi-setting]")].map((row) => row.getAttribute("data-kiroshi-setting"));
  expect(shown).toEqual(["name", "email", "address", "sshKey", "aliases", "projects", "topics", "checks", "policy", "mode"]);
});

it("shows a current lock as the team's effective value and undoes an unlocked personal change", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const locked = screen.getByText("Set by your team", { exact: true });
  await expect.element(locked).toBeVisible();
  const row = locked.element().closest("[data-kiroshi-setting]")!;
  expect(row.textContent).toContain("On");
  expect(row.querySelector("input, button, textarea, [role=switch]")).toBeNull();
  const undo = screen.getByRole("button", { name: "Undo my change: When to choose an identity" });
  await expect.element(undo).toBeVisible();
  await undo.click();
  await expect.element(screen.getByText("Your team's choice", { exact: true })).toBeVisible();
  expect(identityValues()).toEqual({ policy: false });
});

it("uses the host's read-only row when a custom section manages a locked setting", async () => {
  await signInWithIdentity();
  const mount = vi.fn(({ element }: { element: HTMLElement }) => {
    element.textContent = "Custom policy editor";
  });
  const definition = {
    pluginId: IDENTITY,
    contractVersion: "1.1",
    contributions: [{ point: "settings-section", id: "policy-editor", title: "Policy editor", manages: ["policy"], mount }],
  };
  setKiroshiDefinitions([{ source: `${IDENTITY}@1.0.0`, definition }]);
  await using screen = await openSettings(IDENTITY_PATH);
  await expect.element(screen.getByText("Set by your team")).toBeVisible();
  expect(mount).not.toHaveBeenCalled();

  controller.world.locked = {};
  await pluginSettings().reload();
  await expect.element(screen.getByText("Custom policy editor")).toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Always sign commits" })).not.toBeInTheDocument();
});

it("checks text formats and a whole-value pattern, keeps the Controller message at the field, and trims pasted text", async () => {
  await signInWithIdentity();
  useControllerRefusals();
  const { email: emailProblem, address: addressProblem, sshKey: keyProblem } = validation.conflicts;
  await using screen = await openSettings(IDENTITY_PATH);
  const email = screen.getByRole("textbox", { name: "Default email" });
  const address = screen.getByRole("textbox", { name: "Documentation address" });
  const key = screen.getByRole("textbox", { name: "SSH public key" });
  await email.fill(emailProblem.value);
  await userEvent.tab();
  await address.fill(addressProblem.value);
  await userEvent.tab();
  await key.fill(keyProblem.value);
  await userEvent.tab();

  await expect.element(screen.getByRole("alert").filter({ hasText: KEY_HINT })).toBeVisible();
  for (const { conflict: { setting, message } } of [emailProblem, addressProblem, keyProblem]) {
    const row = screen.container.querySelector(`[data-kiroshi-setting="${setting}"]`)!;
    expect(row.querySelector("[role=alert]")?.textContent).toContain(message);
    expect(row.querySelector("[aria-invalid=true]")).not.toBeNull();
  }
  expect(key.element().tagName).toBe("TEXTAREA");
  expect(writes()).toHaveLength(0);
  // The Controller also refuses the draft if a person tries to save it.
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect.element(screen.getByRole("alert").filter({ hasText: KEY_HINT })).toBeVisible();
  expect(identityValues()).toEqual({ policy: false, mode: "Manually" });

  await email.fill("  ana@work.example  ");
  await userEvent.tab();
  await address.fill("  https://example.com/docs  ");
  await userEvent.tab();
  await key.fill("  ssh-ed25519 AAAA sample\n");
  await userEvent.tab();
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(identityValues()).toMatchObject({
    email: "ana@work.example", address: "https://example.com/docs", sshKey: "ssh-ed25519 AAAA sample",
  }));
});

it("adds, renames and removes a row in an object with named text entries", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  await screen.getByRole("button", { name: "Add an entry to Email overrides" }).click();
  const host = screen.getByRole("textbox", { name: "Owner or host", exact: true });
  const email = screen.getByRole("textbox", { name: "Email", exact: true });
  await expect.element(host).toHaveFocus();
  await host.fill("northwind");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Enter a value for “Email”.")).toBeVisible();
  await expect.element(host).toHaveValue("northwind");
  await expect.element(email).toHaveAttribute("aria-invalid", "true");
  expect(writes()).toHaveLength(0);
  await email.fill("ana@northwind.example");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(identityValues()?.aliases).toEqual({ northwind: "ana@northwind.example" }));
  await expect.element(email).toHaveFocus();
  await host.fill("git.example.com");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(identityValues()?.aliases).toEqual({ "git.example.com": "ana@northwind.example" }));
  await expect.element(host).toHaveFocus();
  await screen.getByRole("button", { name: "Remove git.example.com from Email overrides" }).click();
  await vi.waitFor(() => expect(identityValues()?.aliases).toEqual({}));
});

it("keeps a refused rename on its original entry when the earlier entry is removed", async () => {
  await signInWithIdentity();
  Object.assign(identityValues()!, { aliases: { "old-org": "old@x.y", "my-org": "my@x.y", contoso: "contoso@x.y" } });
  await using screen = await openSettings(IDENTITY_PATH);
  const hosts = screen.getByRole("textbox", { name: "Owner or host", exact: true });
  const myHost = hosts.nth(1);
  await expect.element(myHost).toHaveValue("my-org");
  const original = myHost.element();
  await myHost.fill("old-org");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Use a different name. This one is already in the list.")).toBeVisible();
  await screen.getByRole("button", { name: "Remove old-org from Email overrides" }).first().click();
  await expect.element(hosts.first()).toHaveValue("old-org");
  expect(hosts.first().element()).toBe(original);
  await expect.element(hosts.nth(1)).toHaveValue("contoso");
  await hosts.first().click();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(identityValues()?.aliases).toEqual({ "old-org": "my@x.y", contoso: "contoso@x.y" }));
  await expect.element(hosts.first()).toHaveFocus();
});

it("keeps an unfinished new entry when an earlier entry is removed", async () => {
  await signInWithIdentity();
  Object.assign(identityValues()!, { aliases: { "old-org": "old@x.y", contoso: "contoso@x.y" } });
  await using screen = await openSettings(IDENTITY_PATH);
  await screen.getByRole("button", { name: "Add an entry to Email overrides" }).click();
  const host = screen.getByRole("textbox", { name: "Owner or host", exact: true }).last();
  const email = screen.getByRole("textbox", { name: "Email", exact: true }).last();
  const original = host.element();
  await host.fill("new-org");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Enter a value for “Email”.")).toBeVisible();
  await screen.getByRole("button", { name: "Remove old-org from Email overrides" }).click();
  await expect.element(host).toHaveValue("new-org");
  expect(host.element()).toBe(original);
  await email.fill("new@x.y");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(identityValues()?.aliases).toEqual({ contoso: "contoso@x.y", "new-org": "new@x.y" }));
  expect(host.element()).toBe(original);
  await expect.element(email).toHaveFocus();
});

it("keeps grouped controls with their item when an earlier item is removed", async () => {
  await signInWithIdentity();
  Object.assign(identityValues()!, { projects: [{ project: "Retired" }, { project: "Storefront", retries: 2 }] });
  await using screen = await openSettings(IDENTITY_PATH);
  const original = screen.getByRole("textbox", { name: "Retries, item 2" });
  await expect.element(original).toHaveValue("2");
  const input = original.element();
  await original.fill("not a number");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText(/Enter a whole number/)).toBeVisible();
  await screen.getByRole("button", { name: "Remove item 1 from Projects" }).click();
  const remaining = screen.getByRole("textbox", { name: "Retries, item 1" });
  await expect.element(remaining).toHaveValue("2");
  expect(remaining.element()).toBe(input);
  await expect.element(screen.getByText(/Enter a whole number/)).toBeVisible();
  await vi.waitFor(() => expect(identityValues()?.projects).toEqual([{ project: "Storefront", retries: 2 }]));
});

it("removes only the selected occurrence of a repeated scalar item", async () => {
  await signInWithIdentity();
  Object.assign(identityValues()!, { topics: ["Build", "Build", "Deploy"] });
  await using screen = await openSettings(IDENTITY_PATH);
  const entries = screen.getByRole("button", { name: "Remove Build", exact: true });
  await expect.element(entries.last()).toBeVisible();
  const second = entries.last().element();
  await entries.first().click();
  await vi.waitFor(() => expect(identityValues()?.topics).toEqual(["Build", "Deploy"]));
  await expect.element(entries.first()).toBeVisible();
  expect(entries.first().element()).toBe(second);
});

it("adds switches to a list as On and Off, in their order, and removes one by its place", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const add = screen.getByRole("combobox", { name: "Add to Checks" });
  for (const choice of ["Off", "On", "Off"]) {
    await add.click();
    await screen.getByRole("option", { name: choice, exact: true }).click();
  }
  await vi.waitFor(() => expect(identityValues()?.checks).toEqual([false, true, false]));
  const items = () => [...document.querySelectorAll('[data-kiroshi-setting="checks"] li')].map((item) => item.textContent);
  expect(items()).toEqual(["Off", "On", "Off"]);
  await screen.getByRole("button", { name: "Remove Off", exact: true }).first().click();
  await vi.waitFor(() => expect(identityValues()?.checks).toEqual([true, false]));
  expect(items()).toEqual(["On", "Off"]);
});

it("edits scalar members in each array item as a group and removes only the chosen item", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const add = screen.getByRole("button", { name: "Add an item to Projects" });
  await add.click();
  expect(writes()).toHaveLength(0);
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(identityValues()?.name).toBe("Ana Lee"));
  expect(identityValues()?.projects).toBeUndefined();
  const project = screen.getByRole("textbox", { name: "Project, item 1" });
  await project.fill("Northwind");
  await userEvent.keyboard("{Enter}");
  const retries = screen.getByRole("textbox", { name: "Retries, item 1" });
  await retries.fill("3");
  await userEvent.keyboard("{Enter}");
  await screen.getByRole("switch", { name: "Verify commits, item 1" }).click();
  await screen.getByRole("combobox", { name: "Mode, item 1" }).click();
  await screen.getByRole("option", { name: "Manual", exact: true }).click();
  expect(identityValues()?.projects).toBeUndefined();
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(identityValues()?.projects).toEqual([{ project: "Northwind", retries: 3, verify: true, mode: "Manual" }]));

  await add.click();
  await screen.getByRole("textbox", { name: "Project, item 2" }).fill("New project");
  await userEvent.keyboard("{Enter}");
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(identityValues()?.projects).toHaveLength(2));
  await screen.getByRole("button", { name: "Remove item 2 from Projects" }).click();
  await vi.waitFor(() => expect(identityValues()?.projects).toEqual([{ project: "Northwind", retries: 3, verify: true, mode: "Manual" }]));
});


it("restores an edited suggestion on undo and lets the user decline a second suggestion", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const name = screen.getByRole("textbox", { name: "Name", exact: true });
  const email = screen.getByRole("textbox", { name: "Default email" });
  await name.fill("Ana Rivera");
  await userEvent.tab();
  await screen.getByRole("button", { name: "Undo my change: Name" }).click();
  await expect.element(name).toHaveValue("Ana Lee");
  await email.fill("");
  await userEvent.tab();
  await expect.element(email).toHaveValue("");
  expect(writes()).toHaveLength(0);
  await screen.getByRole("button", { name: "Save changes", exact: true }).click();
  await vi.waitFor(() => expect(identityValues()).toEqual({ policy: false, mode: "Manually", name: "Ana Lee" }));
});

it("clears saved formatted and patterned values", async () => {
  await signInWithIdentity();
  Object.assign(identityValues()!, { email: "ana@example.com", address: "https://example.com", sshKey: "ssh-ed25519 AAAA sample" });
  await using screen = await openSettings(IDENTITY_PATH);
  for (const label of ["Default email", "Documentation address", "SSH public key"]) {
    await screen.getByRole("textbox", { name: label }).fill("");
    await userEvent.tab();
  }
  await vi.waitFor(() => expect(identityValues()).toEqual({ policy: false, mode: "Manually" }));
});

it("keeps an untouched suggestion out of the draft after a revision conflict", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const name = screen.getByRole("textbox", { name: "Name", exact: true });
  const save = screen.getByRole("button", { name: "Save changes", exact: true });
  await expect.element(name).toHaveValue("Ana Lee");
  Object.assign(identityValues()!, { name: "Ana Rivera" });
  controller.world.revision += 1;
  await save.click();
  await expect.element(name).toHaveValue("Ana Rivera");
  await save.click();
  await vi.waitFor(() => expect(identityValues()).toMatchObject({ name: "Ana Rivera", email: "ana@example.com" }));
});

it("closes the suggestion save form when another window saved every suggested setting", async () => {
  await signInWithIdentity();
  await using screen = await openSettings(IDENTITY_PATH);
  const name = screen.getByRole("textbox", { name: "Name", exact: true });
  const email = screen.getByRole("textbox", { name: "Default email" });
  const save = screen.getByRole("button", { name: "Save changes", exact: true });
  await expect.element(name).toHaveValue("Ana Lee");
  Object.assign(identityValues()!, { name: "Ana Rivera", email: "ana@work.example" });
  controller.world.revision += 1;
  await save.click();
  await expect.element(name).toHaveValue("Ana Rivera");
  await expect.element(email).toHaveValue("ana@work.example");
  await expect.element(save).not.toBeInTheDocument();
  expect(screen.container.querySelector("[data-kiroshi-draft]")).toBeNull();
  expect(writes()).toHaveLength(1);
});

it("names and marks only the refused member of the second item", async () => {
  await signInWithIdentity();
  Object.assign(identityValues()!, { projects: [{ project: "Storefront" }, {}] });
  useControllerRefusals();
  await using screen = await openSettings(IDENTITY_PATH);
  const contact = screen.getByRole("textbox", { name: "Contact, item 2" });
  await contact.fill("nobody");
  await userEvent.tab();
  await expect.element(screen.getByText(validation.conflicts.projects.conflict.message, { exact: true })).toBeVisible();
  const row = screen.container.querySelector('[data-kiroshi-setting="projects"]')!;
  expect([...row.querySelectorAll('[aria-invalid="true"]')]).toEqual([contact.element()]);
  expect(contact.element().closest("fieldset")?.textContent).toContain(validation.conflicts.projects.conflict.message);
});

it("shows locked lists, entries and grouped items as readable values", async () => {
  await signInWithIdentity();
  Object.assign(controller.world.teamSettings[IDENTITY]!, {
    topics: ["Build", "Deploy"],
    aliases: { "git.example.com": "team@example.com" },
    projects: [{ project: "Storefront", retries: 2 }],
  });
  controller.world.locked[IDENTITY] = ["policy", "topics", "aliases", "projects"];
  await using screen = await openSettings(IDENTITY_PATH);
  await expect.element(screen.getByText("git.example.com: team@example.com")).toBeVisible();
  await expect.element(screen.getByText("Project: Storefront")).toBeVisible();
  await expect.element(screen.getByText("Retries: 2")).toBeVisible();
  const row = screen.container.querySelector('[data-kiroshi-setting="topics"]')!;
  expect(row.textContent).toContain("Build\nDeploy");
  expect(row.querySelector("button, input, textarea")).toBeNull();
});

it.each(["on", "off"])("keeps a plugin with an optional check switchable (%s)", async (use) => {
  await signIn();
  Object.assign(controller.world.plugins[4]!, { use, setup: { ready: false, problem: { prefix: "Use your initials." } } });
  await using screen = await openSettings("/settings/plugins/branch-names");
  await expect.element(screen.getByText("Use your initials.")).toBeVisible();
  expect(screen.container.querySelector('[data-kiroshi-setting="prefix"]')?.textContent).toContain("Use your initials.");
  const toggle = screen.getByRole("switch", { name: "Use <b>Branch</b> Names" });
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await vi.waitFor(() => expect(controller.world.layers[0]?.plugins["branch-names"]?.enabled).toBe(false));
  await screen.getByRole("link", { name: "Plugins" }).click();
  await expect.element(screen.getByRole("link", { name: "Settings: Issue Links" })).toBeVisible();
});

it("shows a general check result even with no fields and retries a failed check", async () => {
  await signIn();
  Object.assign(controller.world.plugins[2]!, { use: "on", setup: { ready: false, unavailable: true } });
  await using screen = await openSettings("/settings/plugins/standup-notes");
  await expect.element(screen.getByText("The plugin did not answer")).toBeVisible();
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByText("Connect your calendar.")).toBeVisible();
  await expect.element(screen.getByRole("switch", { name: "Use Standup Notes" })).toBeChecked();
});

it("uses the same words for locked and editable choices and stores the declared value", async () => {
  const timing = { type: "string", enum: ["on-thread-open", "before-push", "Ask me first"] };
  const settings = {
    mode: { ...timing, title: "When to sign" },
    check: { ...timing, title: "When to check" },
    list: { title: "Events", type: "array", items: timing },
    rules: { title: "Rules", type: "array", items: { type: "object", properties: { mode: { ...timing, title: "When" } } } },
  };
  await signIn({ plugins: [{ ...identity, configuration: { ...identity.configuration, settings } }] });
  controller.world.teamSettings[IDENTITY] = { mode: "on-thread-open", check: "on-thread-open", list: ["before-push"], rules: [{ mode: "before-push" }] };
  controller.world.locked[IDENTITY] = ["mode", "list", "rules"];
  await using screen = await openSettings(IDENTITY_PATH);
  const check = screen.getByRole("combobox", { name: "When to check" });
  await expect.element(check).toHaveTextContent("On thread open");
  const row = (key: string) => screen.container.querySelector(`[data-kiroshi-setting="${key}"]`)!.textContent;
  expect(row("mode")).toContain("On thread open");
  const locked = screen.getByText("On thread open", { exact: true }).elements().find((node) => node.closest('[data-kiroshi-setting="mode"]'))!;
  expect(locked.getBoundingClientRect().right).toBeCloseTo(check.element().getBoundingClientRect().right, 0);
  expect(row("list")).toContain("Before push");
  expect(row("rules")).toContain("When: Before push");
  await check.click();
  await expect.element(page.getByRole("option", { name: "Ask me first" })).toBeVisible();
  await page.getByRole("option", { name: "Before push" }).click();
  await vi.waitFor(() => expect(identityValues()?.check).toBe("before-push"));
  await expect.element(check).toHaveTextContent("Before push");
});
