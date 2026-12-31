# Checking a plugin beside T3 Code's rows

Everything an author needs is in the published guides: [Write your first plugin](../../docs/user/first-plugin.md), [Show a plugin in T3 Code](../../docs/user/plugin-interface.md) and [Write a plugin's backend and publish it](../../docs/user/author-plugins.md). This page has the one thing that needs a checkout of this repository: pictures of your own plugin in T3 Code's real window parts, without a Controller. [`fixtures/places.ts`](fixtures/places.ts) has a small typed example of each place.

## Check your widget beside T3 Code's rows

The [picture check](../../derivation/web/kiroshi/details-pictures.browser.test.tsx) mounts your widget under T3 Code's own controls in Chromium. It uses a 1024 × 720 desktop viewport, checks the card for horizontal overflow and saves each state in light and dark. Compare the last arrow with the branch selector and the expanded text with the label above it. Use a disposable [Kiroshi build checkout](../../derivation/README.md#build-it). Set `WEB` to the absolute path of its `source/apps/web` directory. The checkout needs its pinned dependencies and Playwright Chromium installed.

From your plugin repository, bundle a self-contained `widget.mjs` for the browser. Export a default object with one entry per state. Give each a unique lowercase name starting with a letter, using letters, digits and hyphens. Each entry has a normal widget `mount` and can have an async `show(element)` to drive a control or wait for the result. Use your real mount with made-up data. Stub the operations that supply that data. The check runs without a Controller.

```js
const mount = ({ element, host }) => {
  const row = host.parts.row({ label: "International delivery", value: "18 of 30%" });
  element.append(row);
};

export default {
  "delivery-budget": { mount },
  "no-budget": { mount() {} },
};
```

```sh
mkdir -p "$WEB/src/kiroshi/host/widget-pictures"
cp widget.mjs "$WEB/src/kiroshi/host/widget-pictures/"
pnpm --dir "$WEB" exec playwright install --only-shell chromium
VITE_KIROSHI_PICTURES=plugin pnpm --dir "$WEB" exec vp test run src/kiroshi/host/details-pictures.browser.test.tsx
```

Look in `$WEB/src/kiroshi/host/pictures/` for `delivery-budget-light.png`, `delivery-budget-dark.png` and the other states. Include closed, open, long, failed and empty examples when they apply. Check that both edges line up, the last arrow is visible and an empty widget leaves no divider. The check includes Kiroshi's own examples. Use `VITE_KIROSHI_PICTURES=1` to run those without supplying a module.
