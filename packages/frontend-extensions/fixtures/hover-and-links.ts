import type { FrontendPluginDefinition } from "../src/index.ts";

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3 1h10v14l-5-3-5 3Z"/></svg>';

export default {
  pluginId: "bookmarks",
  contractVersion: "1.5",
  contributions: [
    {
      point: "thread-hover-widget", id: "count", title: "Bookmarks",
      async mount({ element, scope: { thread }, host, signal }) {
        await host.afterRest();
        const { result } = await host.callOperation!<{ saved: number }>("bookmarks/v1/count", {
          target: { kind: "server", environmentId: thread.environmentId }, input: {}, thread, signal,
        });
        if (result.saved > 0) element.append(host.parts!.hoverRow!({ icon, label: "Bookmarks", value: String(result.saved) }));
      },
    },
    {
      point: "link-menu", id: "save", title: "Link menu",
      items({ scope: { link, thread }, host }) {
        if (link.kind !== "web" || thread === null) return [];
        return [{ title: "Bookmark", icon, run() { host.notify!({ title: `Saved ${link.text || link.url}` }); } }];
      },
    },
  ],
} satisfies FrontendPluginDefinition;
