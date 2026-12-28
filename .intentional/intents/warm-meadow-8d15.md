---
kiroshi: minor
---

Set a plugin's values for everyone in a form on the Controller's page. A plugin's page has a **Settings** view with a control for each kind of setting: you set what only service owners see, what users start with, and whether they can change it, and nothing of it needs the team settings as a file. When two owners save at once, the second keeps their edits, sees the newer values and saves again. The same view asks for the address and the credential of each service that a plugin calls. An owner who saves an address allows Kiroshi to call it for that connection, on a shared Controller too, so it needs no place in `pairing-origins` and no restart. A connection that was saved earlier works again too when its address has since been taken out of `pairing-origins`: remove the connection to end it.
