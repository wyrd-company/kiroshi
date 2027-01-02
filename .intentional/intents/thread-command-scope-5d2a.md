---
kiroshi: patch
---

A plugin's `thread.command` now acts only in the thread it runs in, whether the Controller or an Agent holds the pairing. Kiroshi refuses a command that creates, acts on or carries over to another thread, such as an archive that also archives side chats or a stop that also stops delegated tasks, and one that names another thread or server anywhere in its arguments, such as another thread attached to a message as context.
