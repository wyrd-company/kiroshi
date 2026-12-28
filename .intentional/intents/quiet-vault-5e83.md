---
kiroshi: minor
kiroshi-docs: minor
---

Keep the credentials that service owners enter in OpenBao or Vault. When the Controller has a top-level `vault` connection, it writes the credential of a connection to KV version 2 below `vault.write-path` (`--vault-write-path`, `KIROSHI_VAULT_WRITE_PATH`, default `kiroshi`) instead of a file of its own. An owner can also name the path and key of a secret that is there already. A credential that is replaced or deleted in OpenBao counts from the next call, without a restart, and Kiroshi never overwrites or deletes one that somebody else wrote. Give Kiroshi's policy write access to that path, as **Keep credentials in OpenBao** in the documentation shows: with a policy that only reads, `POST /api/connections` with a `bearerToken` is now refused, and a `credential` with a path and key works. Credentials entered before stay where they are and keep working. A plugin can declare the services it calls in `kiroshi.connections`, and the credential of such a connection is used by that plugin alone. A connection that every plugin can call, and one of a plugin, cannot have the same name.
