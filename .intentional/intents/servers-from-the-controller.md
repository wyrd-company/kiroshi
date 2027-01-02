---
kiroshi: minor
---

Update the Agents in your Dev Containers from the Controller. **Servers** says how many servers run the Controller's release and has one button that updates the others, for service owners. One server goes first, and the rest follow once it works. T3 Code and its threads keep running: each Agent waits until no plugin works on it, and goes back to the release before by itself when the new one does not start. The menu beside a server updates that one alone. This works from Kiroshi 0.8.0 on, in containers built with the Dev Container Feature that comes with it. Update any other Agent once on its server. For programs, `POST /api/controller/update-servers` does the same with API version `1.7`, and windows of service owners hear of it through the topic `servers`.
