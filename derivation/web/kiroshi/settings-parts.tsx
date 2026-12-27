// What the list of plugins and a plugin's page in Settings share.
import { Link } from "@tanstack/react-router";
import { CircleAlertIcon } from "lucide-react";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { cn } from "../../lib/utils";
import { getKiroshiActivation, pluginSettingsHref } from "./activation.ts";
import { pluginTitle } from "./plugin-status.ts";
import { createPluginSettings, needsRepair, type PluginSettingsController, type PluginSettingsState } from "./plugin-settings.ts";

let controller: PluginSettingsController | null = null;
export function pluginSettings(): PluginSettingsController {
  controller ??= createPluginSettings(getKiroshiActivation());
  return controller;
}

/** The person's plugins and settings, kept current while something shows them. */
export function usePluginSettings(): PluginSettingsState {
  const settings = pluginSettings();
  useEffect(() => settings.follow(), [settings]);
  return useSyncExternalStore(settings.subscribe, settings.getState, settings.getState);
}

/** The routes join the tree when the router starts, so the generated route types do not list them. */
export const pluginRoute = (pluginId?: string) => pluginSettingsHref(pluginId) as "/settings/about";

/** An address of the Controller's own page, where service owners manage the plugins. */
export const controllerPage = (path = ""): string => new URL(`/controller${path}`, getKiroshiActivation().getState().config?.origin).href;

/** The plugin whose page just closed, for the list that takes its place. */
let returning: string | null = null;
export function leavePluginPage(pluginId: string): void {
  returning = pluginId;
  // Nothing else that opens later is a way back.
  setTimeout(() => (returning = null));
}
export function takeReturningPlugin(): string | null {
  const pluginId = returning;
  returning = null;
  return pluginId;
}

/** Stands in for a plugin's icon. Packages have none. */
export function PluginMark({ title, large = false }: { title: string; large?: boolean }) {
  return (
    <span aria-hidden="true" className={cn("grid shrink-0 place-items-center rounded-lg bg-secondary font-medium text-secondary-foreground", large ? "size-11 text-lg" : "size-9 text-sm")}>
      {[...title][0]?.toUpperCase()}
    </span>
  );
}

export function Banner({ variant, title, children, action, ...props }: { variant: "warning" | "error"; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    // The stock description colours fall below 4.5:1 on the tinted surfaces.
    <Alert variant={variant} role="status" className="[&_[data-slot=alert-description]]:text-foreground" {...props}>
      <CircleAlertIcon />
      <AlertTitle>{title}</AlertTitle>
      {children ? <AlertDescription>{children}</AlertDescription> : null}
      {action ? <AlertAction>{action}</AlertAction> : null}
    </Alert>
  );
}

/** Says which plugins have settings to repair. They save together, so it stands above each of their pages too. */
export function RepairBanner({ settings: { configuration } }: { settings: PluginSettingsState }) {
  if (configuration === null || !needsRepair(configuration)) return null;
  const { conflicts, schemas } = configuration;
  // The setting itself says what is wrong with its value.
  const titleOf = (pluginId = "", setting = "") => {
    const declared = Object.hasOwn(schemas, pluginId) ? schemas[pluginId]!.settings : {};
    return Object.hasOwn(declared, setting) ? (declared[setting]!.title ?? setting) : undefined;
  };
  return (
    <Banner variant="warning" title="Some of your settings are not in use">
      <p>They do not suit your team's settings or an updated plugin, so your last valid ones stay active. Change or undo the marked settings, then save them together.</p>
      <ul className="space-y-1">
        {conflicts.map(({ pluginId, setting, message }) => (
          <li key={`${pluginId ?? ""}:${setting ?? ""}:${message}`}>
            {pluginId ? (
              <>
                <Link to={pluginRoute(pluginId)} className="font-medium underline">
                  {pluginTitle(configuration, pluginId)}
                </Link>
                {": "}
              </>
            ) : null}
            {titleOf(pluginId, setting) ?? message}
          </li>
        ))}
      </ul>
    </Banner>
  );
}
