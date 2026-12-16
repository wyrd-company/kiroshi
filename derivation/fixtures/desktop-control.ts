import { setKiroshiDefinitions } from "../host/registry.ts";

export function installDesktopFixtures(fixtures: Readonly<Record<string, unknown>>): void {
  Object.defineProperty(window, "__KIROSHI_FIXTURES__", {
    value: Object.freeze({
      setEnabled(names: readonly string[]): void {
        const entries = names.map((name) => {
          if (!Object.hasOwn(fixtures, name)) throw new Error(`Unknown Desktop fixture "${name}"`);
          return { source: name, definition: fixtures[name] };
        });
        setKiroshiDefinitions(entries);
      },
    }),
  });
}
