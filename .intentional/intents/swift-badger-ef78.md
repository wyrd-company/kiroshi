---
kiroshi: major
kiroshi-docs: major
---

Add Settings → Plugins to Desktop: sign in to Kiroshi, turn plugins on, approve their permissions and change their settings in one place, replacing the sign-in controls under Settings → About → Legal. Plugin packages declare settings under `kiroshi.configuration`, which team base schemas can tighten, and Kiroshi renders a control for each one. Plugins can add their own panel with the `settings-section` extension point (frontend contract 1.1), and backends read their user's settings with the `config.read` host operation (backend contract and Agent protocol 1.1). API 1.1 adds `configuration` events, and the user documentation gains guides for using plugins and adding settings to one.
