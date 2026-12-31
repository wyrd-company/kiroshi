---
kiroshi: major
---

Things in a thread now belong to the thread. What a plugin keeps for a thread is there for everyone who opens it, whoever or whatever added it, and a plugin can keep data for the whole team the same way. Plugin authors name the owner of each value in `state.read` and `state.write`, with `backendContract` `1.6`. Each value has a revision, so that of two who write at the same time, one is told instead of losing the other's change. Data that a plugin kept for a person before stays theirs and stays where it is.

A plugin's trigger runs once for a new thread instead of once for each person who uses the server, also when the Controller restarts, and it waits up to ten minutes for an Agent that is away for a moment. A shared job is the team's, so any service owner can change it. Neither needs a person who turned the plugin on. They get the team's settings, and no person's settings or data. Update the Agents soon after the Controller, one by one. On an Agent from before 0.7.0, triggers and shared jobs do not run.
