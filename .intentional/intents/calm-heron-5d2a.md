---
kiroshi: minor
---

A plugin's view can show a change as soon as anybody makes it: another person, another window, a coding agent, a job or a trigger. `host.onDataChange` tells it to read again, and also after the connection was away. It never carries the data. List operations that only read in `kiroshi.backend.sharedReads`, and one run answers everybody who asks the same at the same time.

A coding agent that calls a plugin's tool with wrong arguments reads which ones, so it can try again. A tool can end a call with its own words through `fail`.

A plugin of contract `1.6` can read a thread without its messages with `thread.read` and `only: "thread"`. A long thread could not be read at all before.
