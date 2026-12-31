import type { RegisteredContribution } from "../frontend-extensions/index.ts";
import { MenuCheckboxItem, MenuGroup, MenuGroupLabel, MenuSeparator } from "../../components/ui/menu";
import { setContributionVisible, useContributionVisibility } from "./activation-react.ts";
import { pluginTitle } from "./plugin-status.ts";
import { useKiroshiRegistry } from "./registry.ts";
import { usePluginSettings } from "./settings-parts.tsx";

export function KiroshiDetailsMenu() {
  const widgets = useKiroshiRegistry().contributions("thread-details-widget");
  return widgets.length ? <PluginItems widgets={widgets} /> : null;
}

function PluginItems({ widgets }: { widgets: readonly RegisteredContribution<"thread-details-widget">[] }) {
  const visible = useContributionVisibility();
  const { configuration } = usePluginSettings();
  return (
    <>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>Plugins</MenuGroupLabel>
        {widgets.map((widget) => {
          const name = configuration && pluginTitle(configuration, widget.pluginId);
          const multiple = widgets.some((other) => other !== widget && other.pluginId === widget.pluginId);
          return (
            <MenuCheckboxItem
              key={widget.qualifiedId}
              checked={visible(widget)}
              onCheckedChange={(checked) => setContributionVisible(widget, checked)}
            >
              {!name || name === widget.pluginId ? widget.title : multiple ? `${name} · ${widget.title}` : name}
            </MenuCheckboxItem>
          );
        })}
      </MenuGroup>
    </>
  );
}
