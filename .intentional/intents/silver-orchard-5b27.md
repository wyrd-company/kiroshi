---
kiroshi: minor
kiroshi-docs: minor
---

List, add and update the plugins of a GitHub organization. On **Add a plugin**, a service owner chooses **Add GitHub organization** and enters its name and a classic token with the scope `read:packages`. Its plugins then stand in the same list as those from npm, and an installed one gets its newer versions from there. Kiroshi tries a token before it keeps it, keeps it in OpenBao or Vault when the Controller is connected to one, and sends it to GitHub alone. When a source does not answer or a token stops working, the page names it and the others stay listed. A plugin on GitHub needs `kiroshi-plugin` among the `keywords` in its `package.json`, as on npm. In API `1.3`, `/api/plugin-sources` manages the organizations, and `GET /api/plugin-catalog` takes `source` to ask one source alone.
