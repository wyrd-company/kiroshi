---
kiroshi: minor
kiroshi-docs: minor
---

Let plugins put text at the cursor of the message box with `host.insertComposerText(text, { thread })`, in frontend extension contract `1.2`. The call never sends the message or removes selected text, and refuses when the message box shows another thread, is hidden or takes no text. Plugins written for contract `1.0` and `1.1` keep working.
