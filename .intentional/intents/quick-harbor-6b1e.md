---
kiroshi: minor
kiroshi-docs: minor
---

Sign in on the Controller's page without a code: opening it takes you to your identity provider and brings you back signed in, to the page you asked for. A sign-in now lasts 30 days by default instead of 12 hours, and 12 hours at most on the Controller's page. Set `session-ttl` to keep a shorter time. A coding agent's thread session lasts 12 hours at most, also when `session-ttl` is longer. Service owners can list who has an account and sign a person out everywhere through the API.
