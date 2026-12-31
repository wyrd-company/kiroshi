---
kiroshi: patch
---

The log says why a plugin's backend failed. When a backend throws, ends early, does not load or is stopped, the Controller or the Agent that ran it writes one `plugin-failed` line with the operation and the last lines of the backend's error output. The caller still reads none of it. One plugin gets at most five such lines a minute.
