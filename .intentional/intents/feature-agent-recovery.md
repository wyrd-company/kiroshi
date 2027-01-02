---
kiroshi-feature: minor
---

Keep an Agent working through an update. With the role `agent`, `kiroshi-update` waits for a moment when no plugin works on the Agent, gives the new release one trial start and goes back to the release before by itself when it does not start, also without a network. It then waits until the Agent is connected and ready. Service owners can also update these Agents from **Servers** on the Controller. An Agent is now installed in `/opt/kiroshi`, so a mount over the home directory no longer hides the version that the image installed. Rebuild your containers once to get this. Controllers and combined installations update as before.
