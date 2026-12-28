---
kiroshi: major
kiroshi-docs: major
---

Send a plugin's connection credential only while its installed version asks for one. A credential that you stored through the API for a connection declared without one is no longer sent, so a service that also answers without a credential treats these calls as nobody's. Plugin authors who want it used have to declare `"credential": true` for the connection. Until now a stored credential was also sent after an update of the plugin declared that the connection needs none, such as one that has Kiroshi sign the calls instead. A token that had been retired then stopped every call, and one that had not still went to a service with no use for it. What is stored stays, and is used again when a version asks for a credential. Connections that every plugin can call are sent their credential as before.
