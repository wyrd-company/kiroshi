---
kiroshi: minor
---

Kiroshi now provides host API 1.1.0 and the frontend contract 1.5. A plugin whose frontend declares `contractVersion: "1.5"` declares `hostApi: "^1.1.0"`, so an owner of an older Kiroshi reads that the version needs a newer one instead of installing a plugin that cannot load. Plugins that declare `^1.0.0` keep working unchanged. The service API and the Agent protocol are 1.7, and `incompatibleUpdate` of `GET /api/plugins` reaches callers of API 1.7.
