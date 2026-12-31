# Checking configuration

Install the service dependencies with `pnpm --dir packages/service install --frozen-lockfile`. Run these checks from the repository root.

- `node --test --test-concurrency=2 scripts/configuration-check/layers.test.mjs` uses the edit and reset functions from T3 Code’s Settings → Plugins with a real Controller and plugin. The member has three personal layers, two of which set the same field. The check compares what Settings reads with what the plugin receives at each step.
- `node --test --test-concurrency=2 packages/service/test/configuration.test.mjs` covers concurrent saves, isolation between accounts, provenance and recovery when a later team change conflicts with a personal setting.
- `node scripts/controller-page-check/check.mjs --only places --out /tmp/kiroshi-places` uses Chromium to import a team settings file, check the source beside the setting and restore the previous values from Activity. The [browser check](../controller-page-check/README.md) captures the pages in both colour schemes at desktop and phone widths.
