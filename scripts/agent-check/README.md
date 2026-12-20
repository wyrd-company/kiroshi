# Kiroshi Agent live check

This folder verifies Kiroshi Agent identity, enrollment, server confirmation, recovery, replacement, revocation, combined mode, and Agent-held pairings against two isolated unmodified T3 Code v0.1.16 servers.

## Live check (`live-check.mjs`)

Runs two isolated unmodified T3 Code v0.1.16 servers from the verified release archive, Dex v2.44.0 in Docker, a Kiroshi Controller with two standalone Agents, and a combined-mode Kiroshi installation alongside an unmodified server. Verifies every Agent protocol connection with `checkTranscript`.

```sh
pnpm --dir packages/service install --frozen-lockfile
node scripts/agent-check/live-check.mjs --input release-inputs/v0.1.16.json \
  --server-archive <downloads>/t3-0.1.16-linux-x64.tar.gz \
  --upstream <t3code clone>/.git --out <new evidence folder>
```
