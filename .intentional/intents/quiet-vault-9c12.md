---
kiroshi: major
kiroshi-docs: major
---

Refuse a pasted credential when OpenBao or Vault lets Kiroshi only read. With a top-level `vault` connection, `POST /api/connections` with a `bearerToken` writes the credential there and not to a file of Kiroshi's own, so the request fails when the policy allows no write below `vault.write-path`. Give the policy that access, as **Keep credentials in OpenBao** in the documentation shows, or send a `credential` with the path and key of a secret that is there already. Credentials entered before keep working.
