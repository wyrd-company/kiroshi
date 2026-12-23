---
kiroshi: minor
kiroshi-docs: minor
---

Agents now request enrollment themselves: start an Agent with only the Controller's address and its T3 Code server, compare the fingerprint on the Controller's Agents & Tags page, and approve it. No enrollment code is needed, though codes still work, and no state directory: a standalone Agent keeps its state in `~/.local/state/kiroshi/agent` unless you choose another. A combined installation's local Agent requests enrollment the same way. This adds Agent protocol 1.2, so an Agent enrolling with an older Controller still needs a code.
