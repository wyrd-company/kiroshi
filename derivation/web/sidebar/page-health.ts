import { createStore, type StoreApi } from "zustand";
import type { RegisteredContribution } from "../frontend-extensions/index.ts";

type Page = RegisteredContribution<"sidebar-page">;

// A failed page cannot act on a dot. Remember it until a successful mount, even if the
// sidebar was closed at the time. A replacement registration starts with its own state.
const failures = new WeakMap<Page, StoreApi<boolean>>();

export function pageFailed(page: Page) {
  let store = failures.get(page);
  if (!store) {
    store = createStore<boolean>(() => false);
    failures.set(page, store);
  }
  return store;
}
