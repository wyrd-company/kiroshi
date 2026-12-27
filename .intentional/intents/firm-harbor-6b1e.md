---
kiroshi: major
kiroshi-docs: major
---

Refuse a plugin version older than the pinned one on every request that trusts, pins or adds it, because a plugin can change its stored data when it updates and older code may not read the result. Going back to an earlier version was possible until now: when a new version is faulty, turn the plugin off or remove it until its author publishes a fixed one. The refusal is `incompatible_upgrade` and names the pinned version, which keeps running.
