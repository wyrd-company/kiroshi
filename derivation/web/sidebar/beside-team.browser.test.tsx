// Page icons use the stock footer even when a plugin has an update.
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import "../../components/ChatView";
import { ENVIRONMENT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import { activation, plugin, serveFrontends, startOver } from "../host/setup.fixture.ts";
import { openTeamApp } from "./app.fixture.ts";
import { expectFooter, footer, icon } from "./footer.fixture.ts";
import { useFieldView } from "./fields.tsx";
import { teamExample } from "./team.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const RELEASES = "example.releases";
/** The app for a service owner who is signed in, with a plugin that has a page and fields and a newer version. */
async function open(required: Record<string, { settings: string[]; first: boolean }>) {
  const app = await openTeamApp();
  await startOver((world) => {
    world.user.owner = true;
    world.required = required;
    world.plugins.push({ ...plugin(RELEASES, "Releases", {}), update: { version: "2.0.0" } } as never);
    serveFrontends(world, { [RELEASES]: teamExample().definition });
  });
  return { router: app.router, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
}

beforeEach(() => localStorage.clear());
afterEach(async () => {
  await activation.signOut();
  localStorage.clear();
  useFieldView.setState(useFieldView.getInitialState(), true);
});

it("keeps updates out of the footer", async () => {
  await using app = await open({});
  await expect.element(icon("Releases")).toBeVisible();
  expect(document.querySelector("[data-kiroshi-sidebar-line]")).toBeNull();
  await expectFooter("Releases");
  await icon("Releases").click();
  await expect.element(page.getByText("Spring: 3 threads")).toBeVisible();
  await expectFooter("Releases");
  expect(app.router.state.location.pathname).toBe(`/kiroshi/${RELEASES}/plan`);
  await icon("Releases").click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/shipping`));

  document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!.style.setProperty("--sidebar-width", "208px");
  await expectFooter("Releases");
  expect(footer().scrollWidth).toBeLessThanOrEqual(footer().clientWidth);
});
