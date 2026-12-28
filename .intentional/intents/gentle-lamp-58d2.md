---
kiroshi: minor
---

See what a plugin still needs on a server. Some plugins need something there that Kiroshi cannot do, such as a program in front of `git`. Such a plugin can now say so: its page shows **One step left** beside the server, with the command to copy and a button that checks again once you ran it. Kiroshi never runs the command. When the plugin gives no usable answer within 10 seconds, the page says so and the plugin keeps running. Plugin authors name an operation of their backend as `check` in backend contract `1.4`, which Kiroshi alone runs, for no user and without any of the host operations. In API `1.3`, `GET /api/plugins` gives service owners the answers as `checks`, and `POST /api/plugins/<plugin-id>/check` asks one server again.
