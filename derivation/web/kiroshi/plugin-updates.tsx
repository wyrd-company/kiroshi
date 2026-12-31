// Owner notices for newer plugin versions from the Controller's installed plugin list.
import { CircleArrowUpIcon, ExternalLinkIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import type { LiveActivationState } from "./activation.ts";
import { isCovered, subscribeCover } from "./cover.ts";
import { listed, pluginTitle } from "./plugin-status.ts";
import type { PluginSettingsState } from "./plugin-settings.ts";
import { controllerPage } from "./settings-parts.tsx";

export function useShowPluginUpdates({ status, user }: LiveActivationState, { error }: PluginSettingsState): boolean {
  const covered = useSyncExternalStore(subscribeCover, isCovered);
  return !covered && error === null && status === "signed-in" && user?.owner === true;
}

export function PluginUpdateLink({ pluginId }: { pluginId: string | undefined }) {
  const path = pluginId === undefined ? "" : `/plugins/${encodeURIComponent(pluginId)}/update`;
  return (
    <Button size="sm" variant="outline" render={<a href={controllerPage(path)} target="_blank" rel="noopener noreferrer" />}>
      {pluginId === undefined ? "Review updates" : "Review update"} <ExternalLinkIcon aria-hidden="true" />
    </Button>
  );
}

export function PluginUpdateNotice({ activation, settings }: { activation: LiveActivationState; settings: PluginSettingsState }) {
  const show = useShowPluginUpdates(activation, settings);
  const { configuration, plugins } = settings;
  if (!show || configuration === null) return null;

  const updates = plugins.flatMap(({ pluginId, update }) =>
    update ? [{ pluginId, title: pluginTitle(configuration, pluginId), version: update.version }] : [],
  );
  const [first] = updates;
  if (!first) return null;
  const single = updates.length === 1;
  const title = single
    ? `${first.title} ${first.version} is available`
    : `${updates.length} plugin updates are available`;

  return (
    <Alert variant="info" role="status" className="wrap-anywhere" data-kiroshi-update-notice="">
      <CircleArrowUpIcon aria-hidden="true" />
      <AlertTitle dir="auto">{title}</AlertTitle>
      {single ? null : <AlertDescription dir="auto">{listed(updates.map(({ title }) => title))}</AlertDescription>}
      <AlertAction><PluginUpdateLink pluginId={single ? first.pluginId : undefined} /></AlertAction>
    </Alert>
  );
}
