import base from "../change-set.mjs";
import { withDesktopFixtures } from "./desktop-change-set.mjs";

export function sidebarFixtureChangeSet(additionalFixtures = []) {
  const fixture = withDesktopFixtures(base, ["sidebar", ...additionalFixtures]);
  return {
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
        id: "fixture/sidebar-stock-groups",
        purpose: "runtime",
        reason: "Assign existing synthetic threads to a stock thread group through the release RPC client.",
        kind: "add",
        from: "derivation/fixtures/sidebar-stock-groups.ts",
        to: "apps/web/src/kiroshi/fixtures/sidebar-stock-groups.ts",
      },
      {
        id: "fixture/sidebar-seed-import",
        purpose: "runtime",
        reason: "Include the Desktop setup helper only in this test build.",
        kind: "edit",
        file: "apps/web/src/main.tsx",
        anchor: 'import { installDesktopFixtures } from "./kiroshi/fixtures/desktop-control";\n',
        mode: "after",
        text: 'import "./kiroshi/fixtures/sidebar-seed";\nimport "./kiroshi/fixtures/sidebar-stock-groups";\n',
      },
    ],
  };
}

export default sidebarFixtureChangeSet();
