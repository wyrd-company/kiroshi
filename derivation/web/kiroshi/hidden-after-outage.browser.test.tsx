// A window that starts while the Controller is away, for a person who hid a place before. It runs with upstream's browser suite.
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import "../../components/ChatView";
import type { FakeDriver } from "../../../test/fakeEnvironment";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { KIROSHI_HIDDEN_STORAGE_KEY, kiroshiMemoryKey } from "./activation.ts";
import { activation, CONTROLLER, plugin, serveFrontends, startOver } from "./setup.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const widget = (pluginId: string, title: string, text: string) => ({
  pluginId, contractVersion: "1.4",
  contributions: [{ point: "thread-details-widget", id: "main", title, mount: ({ element }: { element: HTMLElement }) => void (element.textContent = text) }],
});

it("keeps a hidden place hidden when the session check fails at the start", async () => {
  localStorage.setItem(kiroshiMemoryKey(CONTROLLER), JSON.stringify({ session: "stored", account: "ana" }));
  localStorage.setItem(KIROSHI_HIDDEN_STORAGE_KEY, JSON.stringify({ v: 1, byAccount: { [CONTROLLER]: { ana: ["issues/main"] } } }));
  try {
    await using _app = await openTeamApp({ width: 1600, height: 1000 });
    await startOver((world) => {
      world.required = {};
      world.plugins.push(plugin("issues", "Issue Links", {}), plugin("bookmarks", "Bookmarks", {}));
      serveFrontends(world, { issues: widget("issues", "Issue Links", "Issue 42"), bookmarks: widget("bookmarks", "Bookmarks", "Release checklist") });
      world.instead.session = () => new Response(null, { status: 503 });
    }, { signedIn: false });
    expect(activation.getState().status).toBe("reconnecting");
    await page.viewport(1600, 1000);
    await expect.element(page.getByText("Release checklist"), { timeout: 10_000 }).toBeVisible();
    expect(page.getByText("Issue 42").elements()).toHaveLength(0);
  } finally {
    activation.close();
    localStorage.clear();
  }
});
