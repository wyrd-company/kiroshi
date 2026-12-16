import changeSet from "../change-set.mjs";
import { withDesktopFixtures } from "./desktop-change-set.mjs";

const fixture = withDesktopFixtures(changeSet, ["thread-panels"]);

export default {
  ...fixture,
  changes: [
    ...fixture.changes,
    {
      id: "fixture/sidebar-seed",
      purpose: "runtime",
      reason: "Seed deterministic thread IDs on real stock servers using the stock connection.",
      kind: "add",
      from: "derivation/fixtures/sidebar-seed.ts",
      to: "apps/web/src/kiroshi/fixtures/sidebar-seed.ts",
    },
    {
      id: "fixture/sidebar-seed-import",
      purpose: "runtime",
      reason: "Include the Desktop setup helper only in this test build.",
      kind: "edit",
      file: "apps/web/src/main.tsx",
      anchor: 'import { installDesktopFixtures } from "./kiroshi/fixtures/desktop-control";\n',
      mode: "after",
      text: 'import "./kiroshi/fixtures/sidebar-seed";\n',
    },
  ],
};
