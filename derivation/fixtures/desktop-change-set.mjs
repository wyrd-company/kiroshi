// Explicit, test-only overlay. Default builds do not copy the fixture modules or install their API.
export function withDesktopFixtures(changeSet, fixtures) {
  return {
    ...changeSet,
    changes: [
      ...changeSet.changes,
      ...fixtures.map((name) => ({
        id: `fixture/${name}`,
        purpose: "runtime",
        reason: "Loads only the named synthetic definition in a disposable Desktop check.",
        kind: "add",
        from: `derivation/fixtures/${name}.ts`,
        to: `apps/web/src/kiroshi/fixtures/${name}.ts`,
      })),
      {
        id: "fixture/desktop-control",
        purpose: "runtime",
        reason: "Lets the check enable and unload the named synthetic definitions in the running window.",
        kind: "add",
        from: "derivation/fixtures/desktop-control.ts",
        to: "apps/web/src/kiroshi/fixtures/desktop-control.ts",
      },
      {
        id: "fixture/desktop-start",
        purpose: "runtime",
        reason: "Installs the fixture control in the synthetic build only.",
        kind: "edit",
        file: "apps/web/src/main.tsx",
        anchor: 'import { startKiroshi } from "./kiroshi/host/runtime";\n',
        mode: "after",
        text: [
          'import { installDesktopFixtures } from "./kiroshi/fixtures/desktop-control";',
          ...fixtures.map((name, index) => `import fixture${index} from "./kiroshi/fixtures/${name}";`),
          `installDesktopFixtures({ ${fixtures.map((name, index) => `${JSON.stringify(name)}: fixture${index}`).join(", ")} });`,
          "",
        ].join("\n"),
      },
    ],
  };
}
