// Owner notices for newer plugin versions from the Controller's installed plugin list.
import { ExternalLinkIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { Button } from "../../components/ui/button";
import type { LiveActivationState } from "./activation.ts";
import { isCovered, subscribeCover } from "./cover.ts";
import type { PluginSettingsState } from "./plugin-settings.ts";
import { controllerPage } from "./settings-parts.tsx";

export function useShowPluginUpdates({ status, user }: LiveActivationState, { error }: PluginSettingsState): boolean {
  const covered = useSyncExternalStore(subscribeCover, isCovered);
  return !covered && error === null && status === "signed-in" && user?.owner === true;
}

export function PluginUpdateLink({ pluginId }: { pluginId: string }) {
  const path = `/plugins/${encodeURIComponent(pluginId)}/update`;
  return (
    <Button size="sm" variant="outline" render={<a href={controllerPage(path)} target="_blank" rel="noopener noreferrer" />}>
      Review update <ExternalLinkIcon aria-hidden="true" />
    </Button>
  );
}
