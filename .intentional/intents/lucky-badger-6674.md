---
kiroshi: minor
---

Decide through the API what holds for everyone who uses a plugin. `POST /api/configuration/base` takes `required`, which turns a plugin on for everyone and names the settings that each user has to fill in, `locked`, the settings that only the team sets, and `owner`, the values of settings that only service owners see. What a user chose comes back when you lift a requirement or a lock. In API `1.3`, `POST /api/plugins/add` also adds a plugin as `required`, and `GET /api/plugins/<plugin-id>/people` lists what each user still has to do. Plugins declare the settings of each user and of owners alone in backend contract `1.4`, and read the values of both with `config.read`. Removing a plugin clears what you required, locked and set for owners.
