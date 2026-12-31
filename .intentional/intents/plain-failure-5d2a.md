---
kiroshi: patch
---

When a plugin's backend fails on a T3 Code server, the plugin's window code gets the error `backend_failed`, as it does for a backend on the Controller. It used to get `invalid_reply`.
