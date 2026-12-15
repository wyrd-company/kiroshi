// Sidebar page routes: `/kiroshi/<pluginId>/<pageId>` followed by an optional path and search.
import { PAGE_ROUTE_PREFIX } from "./contract.ts";
import type { PageLocation } from "./contract.ts";
import { isValidContributionId, isValidPluginId } from "./registry.ts";
import { setOwn } from "./internal.ts";
import { createPageLocation } from "./scope.ts";

export interface PageRoute {
  readonly pluginId: string;
  readonly pageId: string;
  readonly location: PageLocation;
}

/** The route path and query for a page, with each path segment percent-encoded and search keys sorted. */
export function pageHref(pluginId: string, pageId: string, location?: Partial<PageLocation>): string {
  if (!isValidPluginId(pluginId)) throw new TypeError(`invalid plugin ID ${JSON.stringify(pluginId)}`);
  if (!isValidContributionId(pageId)) throw new TypeError(`invalid page ID ${JSON.stringify(pageId)}`);
  const normalized = createPageLocation(location);
  const segments = normalized.path === "" ? [] : normalized.path.split("/");
  const path = [PAGE_ROUTE_PREFIX, pluginId, pageId, ...segments.map(encodeURIComponent)].join("/");
  const query = new URLSearchParams(Object.entries(normalized.search)).toString();
  return query === "" ? path : `${path}?${query}`;
}

/** Parses a route path and optional query, ignoring any fragment. Returns null for any other route. */
export function parsePageHref(href: string): PageRoute | null {
  const withoutFragment = href.split("#", 1)[0] ?? "";
  const queryStart = withoutFragment.indexOf("?");
  const pathname = queryStart === -1 ? withoutFragment : withoutFragment.slice(0, queryStart);
  const query = queryStart === -1 ? "" : withoutFragment.slice(queryStart + 1);
  const parts = pathname.split("/");
  if (parts[0] !== "" || `/${parts[1]}` !== PAGE_ROUTE_PREFIX) return null;
  const [pluginId, pageId] = [parts[2], parts[3]];
  if (!isValidPluginId(pluginId) || !isValidContributionId(pageId)) return null;
  let segments: string[];
  try {
    segments = parts.slice(4).filter((segment) => segment.length > 0).map(decodeURIComponent);
  } catch {
    return null;
  }
  if (segments.some((segment) => segment.includes("/"))) return null;
  const search: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(query)) {
    if (key.length > 0) setOwn(search, key, value);
  }
  return Object.freeze({ pluginId, pageId, location: createPageLocation({ path: segments.join("/"), search }) });
}
