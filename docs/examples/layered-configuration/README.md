# Synthetic layered configuration examples

These synthetic examples demonstrate team base publication, ordered personal layering, inheritance, whole-value list replacement, provenance, update timing, invalid revision rollback, and cross-layer conflict detection for the Kiroshi Controller configuration web UI (`/controller`). None of these examples install or activate a live plugin package.

## Files

- [base-v1.json](base-v1.json): Initial team base publication (`expectedRevision: 0`) declaring `example.notes` (enabled) and `example.probe` (disabled) together with setting schemas and cross-setting constraints (`in_list`, `lte`, `forbid_when`).
- [personal-layers.json](personal-layers.json): Two ordered personal layers (`workstation` then `focus`) valid against `base-v1.json`. Demonstrates explicit `enabled` booleans on every declared plugin entry, inherited settings (`strictMode`, `timeoutMs`, `checks`), last-declaration-wins (`enabled` on `example.notes` from `focus`), and whole-value list replacement (`tags` becomes `["urgent"]`, never concatenated).
- [base-v2-tightened.json](base-v2-tightened.json): Tightened team base publication (`expectedRevision: 1`) restricting `allowedFormats` to `["markdown"]`, lowering `maxItemsLimit` to `15`, and enabling `strictMode`. Existing sessions remain on revision 1 until next sign-in; when a user with `personal-layers.json` signs in again, combined validation rejects revision 2, rolls back that user's effective configuration to revision 1, and displays visible conflict details naming `workstation`, `defaultFormat`, `maxItems`, and the conflicting base settings.
