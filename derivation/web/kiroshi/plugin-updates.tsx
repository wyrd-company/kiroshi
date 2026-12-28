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

export function PluginUpdateLink({ pluginId, sidebar = false }: { pluginId: string | undefined; sidebar?: boolean }) {
  const path = pluginId === undefined ? "" : `/plugins/${encodeURIComponent(pluginId)}/update`;
  return (
    <Button size={sidebar ? "xs" : "sm"} variant="outline" render={<a href={controllerPage(path)} target="_blank" rel="noopener noreferrer" />}>
      {pluginId === undefined ? "Review updates" : "Review update"} <ExternalLinkIcon aria-hidden="true" />
    </Button>
  );
}

export function PluginUpdateNotice({ activation, settings, sidebar = false }: { activation: LiveActivationState; settings: PluginSettingsState; sidebar?: boolean }) {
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
    : `${updates.length} plugin updates${sidebar ? "" : " are available"}`;

  return (
    <Alert
      variant={sidebar ? "sidebar" : "info"}
      role="status"
      className={sidebar ? "wrap-anywhere [&_[data-slot=alert-description]]:text-sidebar-foreground" : "wrap-anywhere"}
      data-kiroshi-sidebar-line={sidebar ? "update" : undefined}
      data-kiroshi-update-notice={sidebar ? undefined : ""}
    >
      {sidebar ? null : <CircleArrowUpIcon aria-hidden="true" />}
      <AlertTitle dir="auto">{title}</AlertTitle>
      {single ? null : <AlertDescription dir="auto">{listed(updates.map(({ title }) => title))}</AlertDescription>}
      <AlertAction><PluginUpdateLink pluginId={single ? first.pluginId : undefined} sidebar={sidebar} /></AlertAction>
    </Alert>
  );
}
