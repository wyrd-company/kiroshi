---
kiroshi: minor
kiroshi-docs: minor
---

Let plugins keep data that all their users share, with the `shared.list`, `shared.read`, `shared.write` and `shared.delete` host operations in backend contract `1.2` and Agent protocol `1.3`. Users approve reading and changing shared data separately from private data, Kiroshi records who made each change, and a change to an entry someone else has edited is refused instead of overwriting it. Update Agents to run plugins that use shared data there; other plugins keep working on earlier Agents.
