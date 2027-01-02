---
kiroshi: patch
---

When an owner upgrades a plugin while a connected Agent is still running an earlier invocation, the Agent now keeps the previous version's package files on disk until the last in-flight invocation on that version finishes, while immediately reporting the new version active for new calls and cleaning up the old package directory once draining ends.
