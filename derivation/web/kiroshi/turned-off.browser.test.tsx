// What an open window does with the button of a plugin in the message box while it is paused, and when an owner turns it off. It runs with upstream's browser suite.
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import "../../components/ChatView";
import type { FakeDriver } from "../../../test/fakeEnvironment";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { activation, controller, plugin, serveFrontends, startOver } from "./setup.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

it("keeps the button of a paused plugin in the message box, and takes that of one that is turned off away at once", async () => {
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>';
  try {
    await using _app = await openTeamApp({ width: 1600, height: 1000 });
    await startOver((world) => {
      world.required = {};
      world.plugins.push(plugin("prompts", "Quick Prompts", {}));
      serveFrontends(world, { prompts: { pluginId: "prompts", contractVersion: "1.4", contributions: [{ point: "composer-button", id: "main", title: "Quick Prompts", icon, mount() {} }] } });
    });
    await page.viewport(1600, 1000);
    const button = page.getByRole("button", { name: "Quick Prompts" });
    await expect.element(button, { timeout: 10_000 }).toBeVisible();
    const suspend = async (reason: string) => {
      controller.world.instead.activation = () => new Response(JSON.stringify({ revision: 1, user: controller.world.user, plugins: [], suspended: [{ pluginId: "prompts", version: "1.0.0", reason, detail: reason }] }), { headers: { "Content-Type": "application/json" } });
      await activation.refresh();
    };
    await suspend("server-unreachable");
    await expect.element(button).toBeVisible();
    await suspend("plugin-disabled");
    await expect.element(button).not.toBeInTheDocument();
  } finally {
    activation.close();
    localStorage.clear();
  }
});
