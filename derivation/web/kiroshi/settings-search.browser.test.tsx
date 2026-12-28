import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { SettingsSidebarNav } from "../../components/settings/SettingsSidebarNav";
import { SidebarProvider } from "../../components/ui/sidebar";
import { render, stubGlobal } from "../../../test/render";
import { startKiroshiActivation } from "./activation.ts";

it("keeps stock Settings search when there is no Kiroshi service", async () => {
  const fetch = window.fetch.bind(window);
  using _fetch = stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/kiroshi-config.json")
      ? Promise.resolve(new Response(null, { status: 404 }))
      : fetch(input, init),
  );
  await page.viewport(1280, 900);
  await startKiroshiActivation();
  await using screen = await render(
    <SidebarProvider>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = screen.getByRole("combobox", { name: "Search settings" });

  await search.fill("plugins");
  await expect.element(screen.getByText("No settings found")).toBeVisible();
  await search.fill("kiroshi");
  await expect.element(screen.getByText("No settings found")).toBeVisible();
  await search.fill("theme");
  await expect.element(screen.getByRole("option", { name: /^Themes\s*Appearance$/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => screen.router?.state.location).toMatchObject({ pathname: "/settings/appearance", hash: "appearance" });
});
