---
kiroshi: patch
---

The log says why a plugin's backend failed. When a backend throws, ends early, does not load or is stopped, the Controller or the Agent that ran it writes one `plugin-failed` line with the operation and the last lines of the backend's error output. The caller still reads none of it. One plugin gets at most five such lines a minute.

A call to a plugin on a server now ends with the same code as one on the Controller, in the Controller's own words, also when the backend ran out of time or memory there. Some of those ends read as a reply that breaks the contract.
