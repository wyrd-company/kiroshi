# Controller page browser check

`check.mjs` walks the pages at `/controller` in Chromium (`agent-browser`), against a Controller with made-up people, servers and published plugins. It adds plugins by mouse and keyboard, reviews and approves a server, and signs a person out of another open browser. It also checks which pages, servers and controls a member can see. On each page it checks that:

- `axe` finds no accessibility violation, on a computer in the light scheme and on a phone in the dark one. The check first plants a button without a name and pale text, and fails when `axe` misses them.
- Nothing is wider than a phone.
- The words policy, binding, pin, layer and revision stay under **Advanced**.

It takes about a minute. Install the service dependencies first, then run it with an output folder outside the Git worktree:

```sh
pnpm --dir packages/service install --frozen-lockfile
node scripts/controller-page-check/check.mjs --out /tmp/kiroshi-page-check
```

It writes `results.json`, four screenshots of each page (computer and phone, light and dark), `adding.gif` and `server-approval.gif`. It exits 0 only when every check passes. It needs `agent-browser` and `ffmpeg`.

Add `--docs` to also replace the Controller plugin, Servers and People images in `docs/user/assets/`.

To look at the pages yourself, run `node scripts/controller-page-check/world.mjs` and open the address it prints. You are signed in as an owner without a form.
