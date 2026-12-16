import { useSyncExternalStore } from "react";
import { emptyRegistry, getKiroshiRegistry, subscribeKiroshiRegistry } from "./registry-store.ts";
import type { Registry } from "../frontend-extensions/index.ts";

export { getKiroshiRegistry, setKiroshiDefinitions } from "./registry-store.ts";

export function useKiroshiRegistry(): Registry {
  return useSyncExternalStore(subscribeKiroshiRegistry, getKiroshiRegistry, () => emptyRegistry);
}
