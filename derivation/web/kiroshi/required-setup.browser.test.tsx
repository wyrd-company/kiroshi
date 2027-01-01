// Required plugins answer for themselves. Exercise the same form, activation and settings store as Desktop.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("../../state/environments"), async (original) => ({ ...(await original()), useEnvironments: (() => ({ environments: [] })) as never }));

import "../../index.css";
import { render } from "../../../test/render";
import { pluginSettings } from "./settings-parts.tsx";
import { KiroshiSetup } from "./setup-first.tsx";
import { activation, announce, controller, ID, KEY, startOver } from "./setup.fixture.ts";

async function openWindow(change: Parameters<typeof startOver>[0] = () => {}) {
  await startOver(change);
  return render(<KiroshiSetup />);
}

afterEach(async () => {
  await activation.signOut();
  localStorage.clear();
});

const finish = () => page.getByRole("button", { name: "Continue" });
const key = () => page.getByRole("textbox", { name: "SSH public key" });
const done = () => vi.waitFor(() => expect(document.querySelector("dialog[open]")).toBeNull());

it("submits a key despite its pattern and puts the plugin's refusal at the field, with the draft", async () => {
  await using _screen = await openWindow();
  const message = "That is a private key. Paste the public key instead.";
  controller.world.refusal = { ready: false, problem: { sshPublicKey: message } };
  await key().fill("private key");
  await finish().click();
  await expect.element(key()).toHaveFocus();
  await expect.element(key()).toHaveAccessibleDescription(message);
  await expect.element(key()).toHaveValue("private key");
  expect(controller.world.requests).toEqual(["PUT personal"]);
  expect(controller.world.layers).toEqual([]);
  controller.world.refusal = { ready: false, problem: "Use your work account." };
  await key().fill(KEY);
  await finish().click();
  await expect.element(page.getByText("Use your work account.")).toBeVisible();
  controller.world.refusal = { ready: true, unavailable: true };
  await finish().click();
  await expect.element(page.getByText("The plugin did not answer. Try again.")).toBeVisible();
  // The text has the focus, so that it is read out. A ring would cut through it.
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("The plugin did not answer. Try again."));
  expect([getComputedStyle(document.activeElement!).outlineStyle, getComputedStyle(document.activeElement!).boxShadow]).toEqual(["none", "none"]);
  await expect.element(key()).toHaveValue(KEY);
  controller.world.refusal = null;
  await page.getByRole("button", { name: "Try again" }).click();
  await done();
  expect(controller.settingsOf(ID)).toEqual({ name: "Ana Lee", defaultEmail: "ana@example.com", sshPublicKey: KEY });
});

it("retries an unavailable plugin without a write and respects the last ready answer", async () => {
  await using _screen = await openWindow((world) => {
    world.plugins[0]!.configuration.settings = {};
    world.setup[ID] = { ready: false, unavailable: true };
    world.retry = { ready: true, unavailable: true };
  });
  await page.getByRole("button", { name: "Try again" }).click();
  await done();
  expect(controller.world.requests).toEqual(["POST setup"]);
  controller.world.required = {};
  controller.world.setup[ID] = { ready: false, problem: "Optional." };
  announce("configuration");
  await vi.waitFor(() => expect(pluginSettings().getState().plugins[0]?.use).toBe("on"));
  expect(document.querySelector("dialog[open]")).toBeNull();
});

/** The settings on the screen, in order. */
const shown = () => [...document.querySelectorAll("dialog[open] [data-kiroshi-setting]")].map((row) => row.getAttribute("data-kiroshi-setting"));

it("shows only what the plugin names, keeps it once it is right and adds what a later answer names", async () => {
  await using _screen = await openWindow();
  await expect.element(key()).toBeVisible();
  // The suggested name and email are named by the check, which knows only what is saved.
  expect(shown()).toEqual(["name", "defaultEmail", "sshPublicKey"]);
  controller.world.refusal = { ready: false, problem: { signCommits: "Choose whether to sign." } };
  await key().fill(KEY);
  await finish().click();
  await expect.element(page.getByText("Choose whether to sign.")).toBeVisible();
  expect(shown()).toEqual(["name", "defaultEmail", "sshPublicKey", "signCommits"]);
  await expect.element(key()).toHaveValue(KEY);
  controller.world.refusal = null;
  await finish().click();
  await done();
});

it.each([
  ["names another setting", { ready: false, problem: { signCommits: "Choose whether to sign." } }, "Choose whether to sign.", ["sshPublicKey", "signCommits"]],
  ["does not come from the plugin", { ready: false, unavailable: true }, "The plugin did not answer. Try again.", ["sshPublicKey"]],
  ["does not come from the Controller", null, "The plugins could not be loaded", ["sshPublicKey"]],
])("stays as it was between a save and an answer that %s", async (_name, answer, text, then) => {
  await using _screen = await openWindow((world) => (world.required = { [ID]: { settings: ["sshPublicKey"] } }));
  await key().fill(KEY);
  const seen = new Set<string>();
  const watch = new MutationObserver(() => seen.add(shown().join()));
  watch.observe(document.querySelector("dialog[open]")!, { childList: true, subtree: true });
  const saved = Promise.withResolvers<void>();
  const release = controller.hold("plugins");
  controller.world.after["PUT personal"] = saved.resolve;
  if (answer) controller.world.setup[ID] = answer;
  else controller.world.broken = true;
  try {
    await finish().click();
    await saved.promise;
    await vi.waitFor(() => expect(pluginSettings().getState().plugins[0]?.setup).toEqual({ ready: false }));
    await expect.element(key()).toHaveValue(KEY);
    expect(shown()).toEqual(["sshPublicKey"]);
  } finally {
    release();
  }
  await expect.element(page.getByText(text)).toBeVisible();
  expect(shown()).toEqual(then);
  watch.disconnect();
  expect([...seen].filter((settings) => ![["sshPublicKey"], then].map(String).includes(settings))).toEqual([]);
  // Nothing that the plugin did not ask for is saved with the next Continue, such as the suggested name.
  controller.world.broken = false;
  delete controller.world.setup[ID];
  controller.world.retry = null;
  await page.getByRole("button", { name: /^(Continue|Try again)$/u }).last().click();
  await done();
  expect(controller.settingsOf(ID)).toEqual({ sshPublicKey: KEY });
});

it("saves nothing that it does not show, also a suggestion", async () => {
  await using _screen = await openWindow((world) => (world.required = { [ID]: { settings: ["sshPublicKey"] } }));
  await expect.element(key()).toBeVisible();
  expect(shown()).toEqual(["sshPublicKey"]);
  await key().fill(KEY);
  await finish().click();
  await done();
  expect(controller.settingsOf(ID)).toEqual({ sshPublicKey: KEY });
});

it("shows an unsaved edit from Settings, because Continue saves it too", async () => {
  await using _screen = await openWindow((world) => (world.required = {}));
  await vi.waitFor(() => expect(pluginSettings().getState().plugins[0]?.use).toBe("on"));
  controller.world.refusal = { ready: false, problem: { signCommits: "Not yet." } };
  await pluginSettings().edit(ID, { settings: { signCommits: true } });
  await pluginSettings().save(ID, {});
  controller.world.refusal = null;
  controller.world.required = { [ID]: { settings: ["sshPublicKey"] } };
  announce("configuration");
  await expect.element(key()).toBeVisible();
  expect(shown()).toEqual(["sshPublicKey", "signCommits"]);
});

it("shows every setting when the plugin names none, and only the missing ones once it answers", async () => {
  await using _screen = await openWindow((world) => (world.setup[ID] = { ready: false, unavailable: true }));
  await expect.element(page.getByText("The plugin did not answer. Try again.")).toBeVisible();
  const every = ["emailOverrides", "name", "defaultEmail", "sshPublicKey", "signCommits"];
  expect(shown()).toEqual(every);
  controller.world.retry = { ready: false, problem: { sshPublicKey: "Add your key." } };
  controller.world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { name: "Ana Lee", defaultEmail: "ana@example.com" } } } }];
  controller.world.revision++;
  await pluginSettings().reload();
  await page.getByRole("button", { name: "Try again" }).click();
  await vi.waitFor(() => expect(shown()).toEqual(["sshPublicKey"]));
  controller.world.setup[ID] = { ready: false, problem: "Use a key or sign your commits." };
  announce("configuration");
  await vi.waitFor(() => expect(shown()).toEqual(every));
});

it("reloads after another window saves first and lets the person submit again", async () => {
  await using _screen = await openWindow();
  await key().fill(KEY);
  controller.world.revision++;
  await finish().click();
  await expect.element(page.getByText(/changed in another window/u)).toBeVisible();
  await expect.element(key()).toHaveValue(KEY);
  await finish().click();
  await done();
});

it("repairs settings that conflict with the team's, also of another plugin, in the same revision", async () => {
  await using _screen = await openWindow((world) => {
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { sshPublicKey: "old key" } }, "branch-names": { enabled: true, settings: { prefix: "a much too long prefix" } } } }];
    world.refuses = (layers) => (String(layers.at(-1)?.plugins["branch-names"]?.settings?.prefix ?? "").length > 10 ? [{ code: "invalid_setting_value", layerName: "Personal", pluginId: "branch-names", setting: "prefix", message: `Setting "prefix" on "branch-names" from layer "Personal" must be at most 10 characters.` }] : []);
  });
  await expect.element(page.getByText("Settings to repair")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Branch Names" })).toBeVisible();
  await expect.element(page.getByText("This must be at most 10 characters.")).toBeVisible();
  // The form says what to repair, so the notice above it is not needed.
  expect(page.getByText("Some of your settings are not in use").elements()).toHaveLength(0);
  await page.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  await finish().click();
  await expect.element(page.getByRole("textbox", { name: "Prefix" })).toHaveFocus();
  await page.getByRole("textbox", { name: "Prefix" }).fill("ana/");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("textbox", { name: "Prefix" })).toHaveValue("ana/");
  await finish().click();
  await done();
  expect(controller.settingsOf("branch-names")).toEqual({ prefix: "ana/" });
  expect(controller.settingsOf(ID)).toMatchObject({ sshPublicKey: KEY, name: "Ana Lee" });
  expect(controller.world.revision).toBe(2);
});

it("does not leave out a row that is half filled", async () => {
  await using _screen = await openWindow((world) => (world.required = { [ID]: { settings: ["emailOverrides"] } }));
  await page.getByRole("button", { name: "Add an entry to Email for specific owners or hosts" }).click();
  await page.getByRole("textbox", { name: "Owner or host" }).fill("northwind");
  await finish().click();
  const email = page.getByRole("textbox", { name: "Email", exact: true });
  await expect.element(email).toHaveFocus();
  expect(controller.world.requests).toEqual([]);
  await email.fill("ana@northwind.example");
  await finish().click();
  await done();
  expect(controller.settingsOf(ID)).toEqual({ emailOverrides: { northwind: "ana@northwind.example" } });
});

it("distinguishes a busy Controller from a plugin timeout and retries without saving suggestions", async () => {
  await using _screen = await openWindow((world) => {
    world.setup[ID] = { ready: false, unavailable: true };
    world.instead.setup = () => Response.json({ error: { code: "unavailable", target: { kind: "controller" }, message: "The Controller is busy. Try again shortly." } }, { status: 503 });
  });
  const retry = page.getByRole("button", { name: "Try again" });
  await retry.click();
  await expect.element(page.getByText("The Controller is busy. Try again shortly.")).toBeVisible();
  delete controller.world.instead.setup;
  controller.world.retry = { ready: true };
  await retry.click();
  await done();
  expect(controller.world.requests).toEqual(["POST setup"]);
  expect(controller.world.layers).toEqual([]);
});

it("waits for Continue before marking empty fields and focuses the first one", async () => {
  await using _screen = await openWindow((world) => {
    world.plugins[0]!.configuration.settings = { sshPublicKey: { title: "SSH public key", type: "string", own: true } };
    world.required[ID] = { settings: ["sshPublicKey"] };
  });
  await expect.element(key()).toBeVisible();
  expect(page.getByText("Fill this in.").elements()).toHaveLength(0);
  await finish().click();
  await expect.element(key()).toHaveFocus();
  await expect.element(key()).toHaveAccessibleDescription("Fill this in.");
});

it("shows a refusal for a value already saved when the form opens", async () => {
  await using _screen = await openWindow((world) => {
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { sshPublicKey: KEY } } } }];
    world.setup[ID] = { ready: false, problem: { sshPublicKey: "This key has expired." } };
  });
  await expect.element(key()).toHaveValue(KEY);
  await expect.element(key()).toHaveAccessibleDescription("This key has expired.");
});

it("never applies the old answer to a successful save, even while the new list is delayed", async () => {
  await using _screen = await openWindow();
  await key().fill(KEY);
  const saved = Promise.withResolvers<void>();
  const release = controller.hold("plugins");
  controller.world.after["PUT personal"] = saved.resolve;
  try {
    await finish().click();
    await saved.promise;
    await vi.waitFor(() => expect(pluginSettings().getState().configuration?.personal.revision).toBe(2));
    await expect.element(key()).toHaveValue(KEY);
    expect(page.getByText("Fill this in.").elements()).toHaveLength(0);
    expect(document.querySelector("[aria-invalid=true]")).toBeNull();
  } finally {
    release();
  }
  await done();
});

it("holds a general complaint until Continue on an empty form", async () => {
  await using _screen = await openWindow((world) => {
    world.setup[ID] = { ready: false, problem: "Set a signing server." };
    world.plugins[0]!.configuration.settings = { server: { title: "Signing server", type: "string" } };
  });
  await expect.element(finish()).toBeVisible();
  expect(page.getByText("Set a signing server.").elements()).toHaveLength(0);
  await finish().click();
  await expect.element(page.getByText("Set a signing server.")).toBeVisible();
});

it("shows the plugin's message immediately when there is nothing to fill in", async () => {
  await using _screen = await openWindow((world) => {
    world.plugins[0]!.configuration.settings = {};
    world.setup[ID] = { ready: false, problem: "Ask for access." };
  });
  await expect.element(page.getByText("Ask for access.")).toBeVisible();
});

it("names the setting and the service owner when a locked value is refused", async () => {
  await using _screen = await openWindow((world) => {
    world.locked[ID] = ["server"];
    world.plugins[0]!.configuration.settings = { server: { title: "Signing server", type: "string" }, note: { title: "Note", type: "string" } };
    world.setup[ID] = { ready: false, problem: { server: "Choose a server in your region." } };
  });
  await expect.element(page.getByRole("button", { name: "Try again" })).toBeVisible();
  expect(page.getByRole("alert").element().textContent).toBe("Your team sets Signing server. Ask a service owner to correct it. Choose a server in your region.");
  expect(shown()).toEqual([]);
});

it.each([
  ["a message about the whole plugin", { ready: false, problem: "Enter a key." }, "Enter a key."],
  ["a plugin that did not answer", { ready: false, unavailable: true }, "The plugin did not answer. Try again."],
])("does not bring back %s while a refused value is corrected", async (_name, setup, older) => {
  await using _screen = await openWindow((world) => {
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { name: "Ana Lee", defaultEmail: "ana@example.com" } } } }];
    world.setup[ID] = setup;
    world.refusal = { ready: false, problem: { sshPublicKey: "That key was refused." } };
  });
  await expect.element(page.getByText(older)).toBeVisible();
  await key().fill(KEY);
  await page.getByRole("button", { name: /^(Continue|Try again)$/u }).click();
  await expect.element(key()).toHaveAccessibleDescription("That key was refused.");
  await key().fill(`${KEY}-new`);
  await userEvent.tab();
  await vi.waitFor(() => expect(page.getByText("That key was refused.").elements()).toHaveLength(0));
  expect(page.getByText(older).elements()).toHaveLength(0);
});

it("keeps a cleared suggestion empty and says what the plugin needs", async () => {
  await using _screen = await openWindow((world) => {
    world.layers = [{ id: "personal", name: "Personal", plugins: { [ID]: { enabled: true, settings: { name: "Ana Lee", sshPublicKey: KEY } } } }];
  });
  const email = page.getByRole("textbox", { name: "Default email" });
  await expect.element(email).toHaveValue("ana@example.com");
  await email.clear();
  for (let time = 0; time < 2; time++) {
    await finish().click();
    await expect.element(email).toHaveFocus();
    await expect.element(email).toHaveAccessibleDescription("Fill this in.");
    await expect.element(email).toHaveValue("");
  }
  expect(controller.settingsOf(ID)).toEqual({ name: "Ana Lee", sshPublicKey: KEY });
  await email.fill("ana@work.example");
  await finish().click();
  await done();
  expect(controller.settingsOf(ID)).toMatchObject({ defaultEmail: "ana@work.example" });
});
