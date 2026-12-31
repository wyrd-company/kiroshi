// A fresh window with a stored session. Only the Controller's responses are simulated.
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

vi.mock(import("../../state/environments"), async (original) => ({ ...(await original()), useEnvironments: (() => ({ environments: [] })) as never }));

import "../../index.css";
import { render, stubGlobal } from "../../../test/render";
import { kiroshiMemoryKey } from "./activation.ts";
import { KiroshiSetup } from "./setup-first.tsx";
import { activation, CONTROLLER, controller } from "./setup.fixture.ts";

it("keeps the window covered while checking a stored session after an outage at startup", async () => {
  using _runtime = stubGlobal("__KIROSHI__", {});
  const key = kiroshiMemoryKey(CONTROLLER);
  localStorage.setItem(key, JSON.stringify({ session: "stored" }));
  controller.world.signInRequired = true;
  controller.world.down = true;
  const release = controller.hold("session");
  try {
    await using _screen = await render(<><KiroshiSetup /><textarea aria-label="Message" /></>);
    const message = document.querySelector("textarea")!;
    const screen = document.querySelector("dialog[open]");
    expect(screen).not.toBeNull();
    await activation.start();
    await expect.element(page.getByText("Kiroshi does not answer")).toBeVisible();
    const asked = Promise.withResolvers<void>();
    controller.world.after["GET session"] = asked.resolve;
    controller.world.down = false;
    const retry = activation.readConfiguration();
    await asked.promise;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    message.focus();
    expect(document.activeElement).not.toBe(message);
    expect(document.querySelector("dialog[open]")).toBe(screen);
    release();
    await retry;
    await expect.element(page.getByRole("heading", { name: "Set up Git Identity" })).toHaveFocus();
    expect(document.querySelector("dialog[open]")).toBe(screen);
  } finally {
    release();
    activation.close();
    localStorage.removeItem(key);
  }
});
