---
kiroshi: minor
kiroshi-docs: minor
---

Let a plugin ask about a message before it is sent. The message stays in the message box, under the plugin's choices, until you choose, edit it or press Escape. A choice can send it with another model, also one of another provider. A message that waited never joins a turn that began meanwhile: it goes into the queue. A message for the turn in progress goes at once, with the choices beside the message box, and a thread that was stopped at a limit can show a plugin's choices in place of T3 Code's own notice. Kiroshi tells the plugin where a message goes and does not give it the message. Service owners read that before they add the plugin, and each person allows it for themselves. A plugin that is slow or fails keeps no message back for longer than two seconds. For plugin authors, version `1.3` of the frontend extension contract adds the extension point `message-check`, which needs the access `message.check`. **Check a message before it is sent** in the documentation builds a complete plugin.
