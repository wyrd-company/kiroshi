---
kiroshi: minor
kiroshi-docs: minor
---

Extend Kiroshi plugin settings and backend invocation ergonomics ahead of 0.2.0: support `manages` on `settings-section` to hide generic controls for custom-rendered keys with automatic fallback, include human-readable Agent/server `label`s on targets, add `host.openSettings()`, `host.getSettings()`, and `host.onSettingsChange()` across frontend contributions, pass resolved `target` and verified `thread` into backend worker `invoke(message)`, and add server-side `thread.created` backend triggers under `kiroshi.backend.triggers`.
