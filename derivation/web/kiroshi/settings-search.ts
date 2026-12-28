import { normalizeSearchText } from "../../lib/utils";
import { useKiroshiActivationState } from "./activation-react.ts";
import { pluginTitle } from "./plugin-status.ts";
import { pluginRoute, usePluginSettings } from "./settings-parts.tsx";

interface PluginSearchItem {
  readonly id: string;
  readonly title: string;
  readonly sectionLabel: string;
  readonly to: ReturnType<typeof pluginRoute>;
}

export function usePluginSearch(query: string): readonly PluginSearchItem[] {
  const { config } = useKiroshiActivationState();
  const { configuration, plugins } = usePluginSettings();
  const search = normalizeSearchText(query);
  if (config === null || search === "") return [];

  const tokens = search.split(" ");
  const results: PluginSearchItem[] = [];
  if (tokens.every((token) => "kiroshi plugins".includes(token))) {
    results.push({ id: "kiroshi-plugins", title: "Plugins", sectionLabel: "Kiroshi", to: pluginRoute() });
  }
  if (configuration !== null) {
    for (const { pluginId } of plugins) {
      const title = pluginTitle(configuration, pluginId);
      const normalizedTitle = normalizeSearchText(title);
      if (tokens.every((token) => normalizedTitle.includes(token))) {
        results.push({ id: `kiroshi-plugin-${pluginId}`, title, sectionLabel: "Plugins", to: pluginRoute(pluginId) });
      }
    }
  }
  return results;
}
