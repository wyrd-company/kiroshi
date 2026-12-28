// Takes the pictures of what plugins add to the sidebar, for the documentation and for a pull request that
// changes it. It runs only when asked, as derivation/README.md says, and writes to `pictures/` beside this file.
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { FakeDriver } from "../../../test/fakeEnvironment";
import type { FrontendPluginDefinition } from "../frontend-extensions/index.ts";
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

const filterButton = () => page.getByRole("combobox", { name: /^Projects/u });
const icon = (name: string) => page.getByRole("button", { name, exact: true });
const more = {
  pluginId: "example.more",
  contractVersion: "1.0",
  contributions: ["Reviews", "Hosts", "Notes", "Calendar"].map((title, order) => ({ point: "sidebar-page", id: title.toLowerCase(), title, order: order + 1, mount: ({ element }: { element: HTMLElement }) => void element.append(title) })),
} as unknown as FrontendPluginDefinition;

async function take(name: string) {
  await commands.resetPointer();
  // Popups fade in, and a tooltip out.
  await new Promise((resolve) => setTimeout(resolve, 700));
  await page.screenshot({ path: `./pictures/${name}.png` });
}

const themes = ["light", "dark"] as const;

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES).each(themes)("takes the pictures in %s", { timeout: 60_000 }, async (theme) => {
  using _theme = { [Symbol.dispose]: () => document.documentElement.classList.remove("dark") };
  document.documentElement.classList.toggle("dark", theme === "dark");
  await using _app = await openTeamApp({ plugins: [teamExample().definition, more], width: 1000, height: 720 });
  await expect.element(icon("Kiroshi plugins")).toBeVisible();
  await take(`list-${theme}`);
  await icon("Kiroshi plugins").click();
  await take(`more-pages-${theme}`);
  await userEvent.keyboard("{Escape}");
  await icon("Releases").click();
  await take(`page-${theme}`);

  await filterButton().click();
  await icon("Release: All releases").click();
  await take(`menu-${theme}`);
  await page.getByRole("checkbox", { name: "Unplanned" }).click();
  await page.getByRole("option", { name: "billing" }).click();
  await userEvent.keyboard("{Escape}");
  await take(`filtered-${theme}`);
  useFieldView.setState({ leftOut: {}, groupBy: "example.releases/release" });
  await page.getByRole("button", { name: /^Show all projects/u }).click();
  await take(`grouped-${theme}`);
});

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES)("takes the pictures on a phone", { timeout: 60_000 }, async () => {
  await using _app = await openTeamApp({ plugins: [teamExample().definition], width: 390, height: 844 });
  const toggle = page.getByRole("button", { name: "Toggle main sidebar" }).first();
  await toggle.click();
  await take("phone-list");
  await filterButton().click();
  await icon("Release: All releases").click();
  await take("phone-menu");
  await userEvent.keyboard("{Escape}");
  await icon("Releases").click();
  await take("phone-page");
});

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES)("takes the picture of the documentation", { timeout: 60_000 }, async () => {
  await using _app = await openTeamApp({ plugins: [teamExample().definition], width: 860, height: 640 });
  await icon("Releases").click();
  await filterButton().click();
  await icon("Release: All releases").click();
  await take("sidebar-plugins");
});
