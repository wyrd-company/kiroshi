---
kiroshi: patch
---

Plugins work in every thread that T3 Code makes. Kiroshi judged the form of T3 Code's IDs, so a plugin could fail in a thread that another agent had started, or in a kind of thread that a later T3 Code adds. It now passes the ID of a server or a thread on as it is, and one server with an unusual name no longer keeps the window from its plugins. Update the Agents soon after the Controller, one by one. An Agent from before 0.7.0 still accepts only the forms it knows.
