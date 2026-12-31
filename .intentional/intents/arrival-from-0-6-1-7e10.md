---
kiroshi: major
---

Update from 0.6.1 and keep your plugins, their settings and what they saved.

**What you notice.** When your team uses an identity provider, you sign in before you see T3 Code. Then each required plugin that needs something from you asks for it. If you are signed in when the Controller updates, you stay signed in. **Use the standard T3 Code** on either screen lets you work without Kiroshi. No screen asks you to allow a plugin. Those that are on for you work, also if you never allowed them, and can now also do what you once refused them. What you hid stays hidden, and the block of plugins below the sidebar's icons is gone.

**What owners notice.** The servers follow soon after the Controller, one by one, and people keep using the plugins there. What plugins do without a person, such as for a new thread, does not run on a server until its Agent is updated. Coding agents lose the tools of plugins made for 0.6 until the plugin exports them. Every way back needs a backup from before the update.

**What to do.** Everyone signs in, fills in what a required plugin asks for, and turns off optional plugins they do not want. Service owners first remove `KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER` from Agents that have it. Then they back up the Controller before anything updates it, also before a rebuild of a Dev Container, update the Controller, update the Agent on every server, and update the plugins last. Kiroshi ignores the settings of the 0.6 Codex adapter and names them in its log, so remove them when it suits you. **Upgrade, roll back, and recover** in the documentation has the commands for each way of running Kiroshi.
