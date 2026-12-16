// Mutation fixture: base Kiroshi whose details widget region renders its wrapper with no
// contributions. The live Desktop check with --thread-panels empty must fail on this build, which
// shows that its count of contributed regions in the open details card can catch stray markup.
// Build it only to run that check; see scripts/upgrade-rehearsal/README.md.
import changeSet from "../../../derivation/change-set.mjs";

export default {
  ...changeSet,
  changes: [
    ...changeSet.changes,
    {
      id: "fixture/stray-details-region",
      purpose: "runtime",
      reason: "Render the empty details widget region, to prove the empty-registry check catches it.",
      kind: "edit",
      file: "apps/web/src/kiroshi/host/ThreadContributions.tsx",
      anchor: "  if (widgets.length === 0) return null;\n",
      mode: "replace",
      text: "",
    },
  ],
};
