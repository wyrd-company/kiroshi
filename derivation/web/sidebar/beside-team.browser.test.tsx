// What a service owner and a team's requirement add to the sidebar, beside what plugins add to it: the one
// line above the footer, for a plugin update or a setup that is left, and the icons of the plugins' pages in
// the stock row beneath it. In the whole app, with upstream's browser suite.
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import "../../components/ChatView";
import { ENVIRONMENT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import { activation, ID, plugin, serveFrontends, startOver } from "../host/setup.fixture.ts";
import { openTeamApp } from "./app.fixture.ts";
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
const STOCK_ICONS = ["Settings", "Pull requests", "Usage", "Wrapped 2026"];
const footer = () => document.querySelector<HTMLElement>('[data-sidebar="footer"] [data-sidebar="menu"]')!;
const names = () => [...footer().querySelectorAll<HTMLElement>("button")].map((button) => button.getAttribute("aria-label"));
const icon = (name: string) => page.getByRole("button", { name, exact: true });
const line = () => document.querySelector<HTMLElement>("[data-kiroshi-sidebar-line]");
const lines = () => [...document.querySelectorAll<HTMLElement>("[data-kiroshi-sidebar-line]")].map((element) => element.dataset.kiroshiSidebarLine);
/** The line stands above the row of icons, and neither is wider than the sidebar. */
const isAboveTheRow = () => line()!.getBoundingClientRect().bottom <= footer().getBoundingClientRect().top && line()!.scrollWidth <= line()!.clientWidth && footer().scrollWidth <= footer().clientWidth;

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

it("shows the notice of a plugin update above the page icons, and both work", async () => {
  await using app = await open({});
  await expect.element(page.getByText("Releases 2.0.0 is available")).toBeVisible();
  await expect.element(icon("Releases")).toBeVisible();
  expect([lines(), names(), isAboveTheRow()]).toEqual([["update"], [...STOCK_ICONS, "Releases"], true]);
  const review = page.getByRole("link", { name: "Review update" });
  await expect.element(review).toHaveAttribute("href", `http://127.0.0.1:3780/controller/plugins/${RELEASES}/update`);

  await icon("Releases").click();
  await expect.element(page.getByText("Spring: 3 threads")).toBeVisible();
  expect([app.router.state.location.pathname, lines(), names()]).toEqual([`/kiroshi/${RELEASES}/plan`, ["update"], [...STOCK_ICONS, "Releases"]]);
  await icon("Releases").click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/shipping`));

  document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!.style.setProperty("--sidebar-width", "208px");
  await vi.waitFor(() => expect(names()).toEqual([...STOCK_ICONS, "Releases"]));
  expect(isAboveTheRow()).toBe(true);
});

it("gives the line to a setup that the team requires, with the page icons beneath it as before", async () => {
  await using app = await open({ [ID]: { settings: ["sshPublicKey"], first: false } });
  await page.getByRole("button", { name: "Later" }).click();
  await expect.element(page.getByText("Set up Git Identity")).toBeVisible();
  await expect.element(icon("Releases")).toBeVisible();
  expect([lines(), names(), isAboveTheRow()]).toEqual([["setup"], [...STOCK_ICONS, "Releases"], true]);
  await icon("Releases").click();
  await expect.element(page.getByText("Spring: 3 threads")).toBeVisible();
  await page.getByRole("button", { name: "Set it up" }).click();
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(`/settings/plugins/${ID}`));
});
