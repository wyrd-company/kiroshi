#!/usr/bin/env node
// Regenerates setup-first.gif and setup-first.png of the user documentation, in unmodified T3 Code Desktop:
//
//   node scripts/capture-docs/setup-first.mjs --build <out>
//
// It needs what capture.mjs needs, and takes the same options. The service owner puts the setup of a plugin
// before everything else while Ben writes a message, and Ben finishes it. The people, the identity provider
// and the plugin are made up.
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { run, sleep } from "./capture.mjs";
import { assets, ID, openDesktop, picture, PUBLIC_KEY, recordInPlace, startService } from "./required-setup.mjs";

async function main() {
  const service = await startService();
  const desktop = await openDesktop(service, "ben");
  const { page } = desktop;
  await service.add("off");
  await recordInPlace(desktop, join(assets, "setup-first.gif"), async (click) => {
    await sleep(1_500);
    await service.publish({ required: { [ID]: { settings: ["name", "defaultEmail", "sshPublicKey"], first: true } } });
    const screen = page.getByRole("dialog", { name: "Set up Git Identity" });
    await screen.waitFor();
    await sleep(3_000);
    await click(screen.getByRole("textbox", { name: "SSH public key" }));
    await page.keyboard.insertText(PUBLIC_KEY);
    await sleep(1_000);
    await picture(page, join(assets, "setup-first.png"));
    await click(screen.getByRole("button", { name: "Allow and finish" }));
    await screen.waitFor({ state: "detached" });
    await sleep(2_500);
  });
  console.log(`Wrote setup-first.gif and setup-first.png to ${assets}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(main);
