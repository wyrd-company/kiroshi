# Controller page browser check

`check.mjs` walks the pages at `/controller` in Chromium (`agent-browser`), against a Controller with made-up people, servers and published plugins. It adds plugins by mouse and keyboard, requires a plugin and checks who has finished, updates three of them, one that a server cannot run and one that does not accept a team setting, sets every kind of setting for everyone, a credential in a made-up OpenBao and one setting that two owners change at once, does what a plugin needs on a server and looks at every other answer of a check, adds a GitHub organization and a plugin of it, shows what the page says when a source fails, reviews and approves a server, and signs a person out of another open browser. It also checks which pages, servers and controls a member can see. On each page it checks that:

- `axe` finds no accessibility violation, on a computer in the light scheme and on a phone in the dark one. The check first plants a button without a name and pale text, and fails when `axe` misses them.
- Nothing is wider than a phone.
- The words policy, binding, pin, layer and revision stay off the page.

It takes about seven minutes. Install the service dependencies first, then run it with an output folder outside the Git worktree. `--only places`, `--only plugins`, `--only updates`, `--only settings`, `--only people`, `--only checks`, `--only sources`, `--only source-failures` and `--only servers` each run a single walk, and can run at the same time with an output folder each:

```sh
pnpm --dir packages/service install --frozen-lockfile
node scripts/controller-page-check/check.mjs --out /tmp/kiroshi-page-check
```

It writes `results.json`, four screenshots of each page (computer and phone, light and dark), `adding.gif`, `updating.gif`, `settings.gif`, `requiring.gif`, `step.gif`, `sources.gif` and `server-approval.gif`. It exits 0 only when every check passes. It needs `agent-browser` and `ffmpeg`.

Add `--docs` to also replace the images of the walk in `docs/user/assets/`: those of the plugin pages (including `controller-add-list.png` and `controller-add-plugin.png`), Servers and People, with `updates` those of an update, with `settings` those of a plugin's settings, with `people` those of the required plugin flow (`controller-plugin-people.png` and `controller-plugin-people.gif`), with `checks` those of a step that is left on a server, and with `sources` and `source-failures` those of GitHub organizations.

The `places` walk imports and restores team settings, inspects a setting’s source, adds a package from a folder and installs the same version again, and shows what the page says of a newer one and a folder that is not there, changes groups and an existing shared rule, removes an offline server and lets a rejected server ask again. Its Agent retries every half second to keep the walk short. With `--docs` it also replaces the screenshots of those steps.

In the walk `checks`, the server studio runs the `kiroshi agent` program in a process of its own beside a synthetic T3 Code server, with its own home folder and programs. The command of the step runs there for real, and npm fetches the program from the walk's own registry.

In the walk `servers`, an owner updates five servers in Dev Containers. The first does not start and goes back, goes first again and waits for a plugin's work, and the owner stops the rest and begins again. The Agents are real, and the update command and the launcher of the Feature are made up. With `--docs` it replaces `controller-server-updates.png` and `.gif`.

To look at the pages yourself, run `node scripts/controller-page-check/world.mjs` and open the address it prints. You are signed in as an owner without a form.
