# Kiroshi Agent live and Desktop checks

This folder proves Kiroshi Agent identity, enrollment, server confirmation, recovery, replacement, revocation, combined mode, Agent-held pairings, and Desktop frontend continuity against unmodified T3 Code v0.1.16 servers and Desktop.

## Live check (`live-check.mjs`)

Runs two isolated unmodified T3 Code v0.1.16 servers from the verified release archive, Dex v2.44.0 in Docker, a Kiroshi Controller with two standalone Agents, and a combined-mode Kiroshi installation alongside an unmodified server. Verifies every Agent protocol connection with `checkTranscript`.

```sh
pnpm --dir packages/service install --frozen-lockfile
node scripts/agent-check/live-check.mjs --input release-inputs/v0.1.16.json \
  --server-archive <downloads>/t3-0.1.16-linux-x64.tar.gz \
  --upstream <t3code clone>/.git --out <new evidence folder>
```

## Desktop continuity check (`desktop-check.mjs`)

Runs unmodified T3 Code Desktop v0.1.16 against a shared HTTPS Kiroshi Controller (`https://kiroshi.lan:8443`) while two standalone Agents connect outbound from two isolated container network namespaces (each alongside its own loopback-only unmodified v0.1.16 T3 Code server). Proves that stopping, restarting, replacing, and revoking one Agent leaves the other Agent delivering live events and Desktop receiving the signed frontend from the same Controller address and instance without reload or disruption to stock work.

Always hold the workspace Desktop lock around the run:

```sh
flock -x /workspace/t3code/kiroshi node scripts/agent-check/desktop-check.mjs \
  --input release-inputs/v0.1.16.json \
  --kiroshi <kiroshi v0.1.16 build> \
  --image <signed-check Desktop image> \
  --out <new evidence folder>
```
