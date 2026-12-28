---
kiroshi: patch
kiroshi-docs: patch
---

Send a plugin's connection credential only while its version asks for one. Kiroshi used to send the credential that it had stored for a plugin's connection also after an update of the plugin declared that the connection needs none, such as one that has Kiroshi sign the calls instead. A token that had been retired then stopped every call, and one that had not still went to a service with no use for it. Now the installed version says it, as it says which actions the plugin may use. This also holds for a credential that you stored through the API for a connection declared without one. What is stored stays, and is used again when a version asks for a credential. Connections that every plugin can call are sent their credential as before.
