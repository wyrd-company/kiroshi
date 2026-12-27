---
kiroshi: minor
kiroshi-docs: minor
---

Add a plugin with one request, `POST /api/plugins/add` in API `1.2`: it trusts and pins a staged package, runs it in the places you choose, turns it on for everyone or leaves it off until a user turns it on, and approves its required permissions for you. Run a plugin everywhere it can run, also on Agents you approve later, and change where it runs with a `plugin.place` change. Plugins with only a browser bundle can be placed like any other. Policies and bindings you made keep working.
