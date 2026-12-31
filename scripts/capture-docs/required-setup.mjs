#!/usr/bin/env node
// Regenerates required-plugin.gif and required-plugin.png of the user documentation, in unmodified T3 Code Desktop:
//
//   node scripts/capture-docs/required-setup.mjs --build <out>
//
// It takes what capture.mjs takes, except `--git-identity`. The service owner adds a plugin as required
// while Ben writes a message, and Ben sets it up. The people, the identity provider and the plugin are made up.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadIdentity } from "../../packages/service/src/identity.mjs";
import { readCallbackPage, signIn } from "../../packages/service/test/support/extensions.mjs";
import { CONTRACT_HEADERS, startController, startOidcProvider, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";
import { cleanups, PEOPLE, record, run, showPointer, signInFromSettings, sleep, startDesktop } from "./capture.mjs";
import { MESSAGE, writeMessage } from "./connect-server.mjs";

const { values } = parseArgs({ strict: false, options: { build: { type: "string" } } });
export const assets = fileURLToPath(new URL("../../docs/user/assets/", import.meta.url));
export const ID = "northwind.git-identity";
export const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample ben@laptop";

/** A plugin that asks each person for their Git identity, with the settings that the plugin settings design shows. */
function gitIdentity(scratch) {
  const kiroshi = {
    pluginId: ID,
    hostApi: "^1.0.0",
    access: { required: ["config.read", "state.write"], optional: [] },
    configuration: {
      title: "Git Identity",
      description: "Commits and pushes from your threads use your own name, email and SSH key.",
      suggestedRequired: ["name", "defaultEmail", "sshPublicKey"],
      settings: {
        name: { type: "string", title: "Name", description: "Shown as the author of your commits.", own: true, suggest: "account.name", minLength: 1 },
        defaultEmail: { type: "string", title: "Default email", description: "Used unless an owner or host below has its own.", own: true, suggest: "account.email", format: "email" },
        emailOverrides: {
          type: "object",
          title: "Email for specific owners or hosts",
          description: "For repositories of an organization or a Git host that knows you by another email.",
          own: true,
          entries: { key: { title: "Owner or host" }, value: { title: "Email", format: "email" } },
        },
        sshPublicKey: {
          type: "string",
          title: "SSH public key",
          description: "The private key stays on your computer.",
          own: true,
          format: "multiline",
          pattern: "(ssh-(ed25519|rsa)|ecdsa-\\S+|sk-\\S+) \\S+( .*)?",
          patternHint: "Paste the public key: the line in the file whose name ends in .pub.",
        },
        when: { type: "string", title: "Give threads your identity", enum: ["When I open them", "As soon as they are created", "Only when I choose it"] },
      },
    },
    backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.4", operations: [{ name: `${ID}/v1/read`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }] },
  };
  return writePluginPackage(join(scratch, "git-identity"), { name: "@northwind/kiroshi-git-identity", version: "1.0.0", type: "module", kiroshi }, {
    "backend.mjs": "export const invoke = () => [0, {}];\nexport const resume = (outcome) => [0, outcome];\n",
  });
}

/** A Controller with a service owner, and what the owner and Ben do there. */
export async function startService() {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-setup-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const provider = await startOidcProvider();
  cleanups.push(() => provider.close());
  const controller = await startController({ scratch, provider, buildDir: join(resolve(values.build), "source/apps/web/dist"), stateDir: join(scratch, "state") });
  cleanups.push(() => controller.stop());
  provider.setUser(PEOPLE.ana);
  const owner = (await signIn(controller, provider)).done.body.session;
  const call = async (path, body) => {
    const answer = await controller.api(path, { method: "POST", session: owner, body, headers: CONTRACT_HEADERS });
    if (answer.status !== 201) throw new Error(`${path} was refused: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const team = {
    async signInInBrowser(who, authorizationUrl) {
      provider.setUser(PEOPLE[who]);
      return readCallbackPage(await (await fetch(await provider.authorize(authorizationUrl))).text()).typedCode;
    },
  };
  return {
    controller,
    desktop: { origin: controller.origin, publicKey: loadIdentity(join(scratch, "state")).publicKey },
    signIn: (page, who) => signInFromSettings(page, team, who),
    /** Adds the plugin before the owner chooses the settings people must fill in. */
    async add(use) {
      const { stagedId, places, revision, baseRevision } = await call("plugins/stage", { kind: "local", directory: gitIdentity(scratch) });
      await call("plugins/add", { requestId: "add-git-identity", stagedId, places: "everywhere", use, confirm: places.flatMap(({ exposure }) => (exposure ? [exposure] : [])), expectedRevision: revision, expectedBaseRevision: baseRevision });
    },
    /** Publishes another choice for everyone, beside what is there. */
    async publish(change) {
      const { latest } = (await controller.api("configuration", { session: owner })).body.base;
      await call("configuration/base", { expectedRevision: latest.revision, layer: latest.layer, ...change });
    },
  };
}

/** Desktop on a new thread with a message that is not sent, with a person signed in. */
export async function openDesktop(service, who) {
  const page = await startDesktop(service.desktop, { environmentName: "studio" });
  page.setDefaultTimeout(15_000);
  const message = await writeMessage(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Plugins" }).click();
  await service.signIn(page, who);
  await closeSettings(page).click();
  await closeSettings(page).waitFor({ state: "detached" });
  await sleep(6_000); // The question about the account leaves a message for a few seconds.
  return { page, message };
}

export const closeSettings = (page) => page.getByRole("dialog").getByRole("button", { name: "Close", exact: true });

/** Records what `run` does with the window, and fails unless the document, the thread and the message are as they were afterwards. */
export async function recordInPlace({ page, message }, file, run) {
  const loaded = await page.evaluate(() => performance.timeOrigin);
  const address = page.url();
  const click = await showPointer(page);
  await record(page, file, () => run(click));
  await page.evaluate(() => document.getElementById("capture-pointer").remove());
  const after = { loaded: await page.evaluate(() => performance.timeOrigin), address: page.url(), message: await message.innerText() };
  if (after.loaded !== loaded || after.address !== address || after.message.trim() !== MESSAGE) throw new Error(`The window did not stay as it was: ${JSON.stringify(after)}`);
}

/** Takes a picture without the pointer, while a recording shows it. */
export async function picture(page, file) {
  const hide = (hidden) => page.evaluate((value) => (document.getElementById("capture-pointer").hidden = value), hidden);
  await hide(true);
  await page.screenshot({ path: file });
  await hide(false);
}

/** Records Ben being asked while the message is there, and setting the plugin up. `beforeFinish` runs when the form is filled in. */
export async function recordSetup(desktop, service, file, beforeFinish) {
  const { page } = desktop;
  await recordInPlace(desktop, file, async (click) => {
    await sleep(1_500);
    await service.add("required");
    await service.publish({ required: { [ID]: { settings: ["name", "defaultEmail", "sshPublicKey"], first: false } } });
    const question = page.getByRole("alertdialog");
    await question.getByText("Your team uses Git Identity").waitFor();
    await sleep(3_000);
    await click(question.getByRole("button", { name: "Set it up" }));
    await page.getByText("Required by your team").waitFor();
    await sleep(2_000);
    await click(page.getByRole("textbox", { name: "SSH public key" }));
    await page.keyboard.insertText(PUBLIC_KEY);
    await sleep(1_000);
    await beforeFinish?.();
    await click(page.getByRole("button", { name: "Finish", exact: true }));
    await page.getByText("Git Identity is set up").waitFor();
    await sleep(2_500);
    await click(closeSettings(page));
    await sleep(2_000);
  });
}

async function main() {
  const service = await startService();
  const desktop = await openDesktop(service, "ben");
  await recordSetup(desktop, service, join(assets, "required-plugin.gif"), () => picture(desktop.page, join(assets, "required-plugin.png")));
  console.log(`Wrote required-plugin.gif and required-plugin.png to ${assets}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(main);
