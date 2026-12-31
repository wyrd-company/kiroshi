# Layered configuration live browser check

This check exercises the configuration sections under **Advanced** on the Controller's page (`/controller/advanced`), team base publication, ordered personal layering, provenance, a publish that applies at once, two-session isolation, invalid revision rollback, visible conflict details, optimistic revision conflicts, and the dispatch decision for an enabled plugin, using two isolated real Chromium sessions (`agent-browser`) against an isolated Kiroshi Controller and synthetic OIDC provider. No live plugins are installed or activated, and stock Desktop signed frontend serving is verified independently without sign-in.

## Run

Install the service dependencies first, then run the check with an output folder outside the Git worktree:

```sh
pnpm --dir packages/service install --frozen-lockfile
node scripts/configuration-check/live-check.mjs --out /tmp/kiroshi-config-check
```

It writes `results.json`, `report.md`, and desktop (`1280x900`) plus mobile (`390x844`) screenshots under `screenshots/`. The script starts in a failed state and exits 0 only when every check passes and the final step completes.

## Targeted remediation check

To re-verify personal draft editor layer identity across reorders and removals without repeating unaffected checks:

```sh
node scripts/configuration-check/remediation-check.mjs --out /tmp/kiroshi-config-remediation
```
