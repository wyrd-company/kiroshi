import { cpSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

/** Loads the real `frontend-extensions`, `registry-store`, `activation`, and fake DOM from the repo. */
export async function loadFrontendRuntime(scratch) {
  const runtimeDir = join(scratch, "runtime-copy");
  cpSync(new URL("../../../../packages/frontend-extensions/src/", import.meta.url), join(runtimeDir, "frontend-extensions"), { recursive: true });
  cpSync(new URL("../../../../packages/frontend-extensions/test/support/fake-dom.ts", import.meta.url), join(runtimeDir, "fake-dom.ts"));
  cpSync(new URL("../../../../derivation/web/kiroshi/registry-store.ts", import.meta.url), join(runtimeDir, "host", "registry-store.ts"));
  cpSync(new URL("../../../../derivation/web/kiroshi/activation.ts", import.meta.url), join(runtimeDir, "host", "activation.ts"));

  const fe = await import(pathToFileURL(join(runtimeDir, "frontend-extensions", "index.ts")).href);
  const { createLiveActivation, KIROSHI_API_VERSION, kiroshiMemoryKey } = await import(pathToFileURL(join(runtimeDir, "host", "activation.ts")).href);
  const { fakeContainer } = await import(pathToFileURL(join(runtimeDir, "fake-dom.ts")).href);
  return { fe, createLiveActivation, fakeContainer, KIROSHI_API_VERSION, kiroshiMemoryKey };
}
