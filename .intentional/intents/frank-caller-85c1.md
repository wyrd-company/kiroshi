---
kiroshi: minor
kiroshi-docs: minor
---

Let a service outside Kiroshi check who began a plugin's call. With `signed` on a connection, the Controller states in each call whether a person, an agent, a job or a trigger began it, in which plugin and for whom, and signs the call with its signing key. The service reads the public key from `/api/v1/signing-key`, so you enter its address and no credential. With `personOnly` and `controllerOnly`, a connection refuses calls that no person began, or that did not run on the Controller all the way. A plugin declares the three in `kiroshi.connections` with backend contract `1.5`. For a connection that every plugin can call, `POST /api/connections` takes them too, with `onlyPlugin` to limit it to one plugin. The API is `1.4`. Connections without these work as before. **Check who began a call to your service** in the documentation has the code for the service's side.
