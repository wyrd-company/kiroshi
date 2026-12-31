---
kiroshi: major
---

Adding or updating a plugin accepts what it declares for everyone who uses it. Owners choose Required, On by default or Optional. Personal switches and settings survive the upgrade from 0.6.1. A plugin that is on for everyone now works for you even if you never allowed it. If you refused an optional permission for a plugin that is still on, it can now use that permission. You can turn off any plugin except a required one, or return to the bundled T3 Code frontend.

Plugin authors list host capabilities in `kiroshi.uses` with backend contract `1.6`. Older packages keep working with the combined list of required and optional access. The API no longer accepts requests to grant or revoke permissions. Both return HTTP 410.
