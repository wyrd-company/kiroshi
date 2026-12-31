// What the list of plugins and a plugin's page in Settings share.
import { Link } from "@tanstack/react-router";
import { CheckIcon, CircleAlertIcon, CircleCheckIcon, CircleDashedIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { cn } from "../../lib/utils";
import { getKiroshiActivation, pluginSettingsHref, type KiroshiUser } from "./activation.ts";
import { isPersonal } from "./personal-layers.ts";
import { accessText, pluginTitle } from "./plugin-status.ts";
import { createPluginSettings, lockedSettingKeys, needsRepair, requiredSettingKeys, savedSettings, shownConflicts, shownValues, suggestedSettingValue, type InstalledPlugin, type PluginSettingsController, type PluginSettingsState, type SettingSchema } from "./plugin-settings.ts";
import { same, SettingFieldRow, withoutSubject } from "./settings-fields.tsx";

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

/** Keep the package's SVG in an image. Older packages and unreadable images get an initial. */
export function PluginMark({ title, icon, large = false }: { title: string; icon?: string; large?: boolean }) {
  const [failed, setFailed] = useState<string>();
  const size = large ? "size-10" : "size-7";
  if (icon && icon !== failed) {
    return <img alt="" className={cn("shrink-0", size)} src={`data:image/svg+xml,${encodeURIComponent(icon)}`} onError={() => setFailed(icon)} />;
  }
  return (
    <span aria-hidden="true" className={cn("grid shrink-0 place-items-center rounded-lg bg-secondary font-medium text-secondary-foreground", size, large ? "text-lg" : "text-sm")}>
      {[...title][0]?.toUpperCase()}
    </span>
  );
}

export function Banner({ variant, title, children, action, ...props }: { variant: "success" | "warning" | "error"; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    // The stock description colours fall below 4.5:1 on the tinted surfaces.
    <Alert variant={variant} role="status" className="[&_[data-slot=alert-description]]:text-foreground" {...props}>
      {variant === "success" ? <CircleCheckIcon /> : <CircleAlertIcon />}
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

/** One setting of a plugin: its value, whose choice it is and the control to change it. In a `form`, every change waits until the form is saved. */
export function PluginSetting({ pluginId, settingKey: key, schema, settings, user, suggestion, disabled, form, repair = false, repairProblem }: {
  pluginId: string;
  settingKey: string;
  schema: SettingSchema;
  settings: PluginSettingsState;
  user: KiroshiUser | null;
  /** What the person's sign-in suggests while the setting has no value. */
  suggestion: string | undefined;
  disabled: boolean;
  /** `problem` is what the form itself has to say about the setting. */
  form?: { readonly problem: string | undefined };
  /** Whether it stands among the settings to repair in the setup form. */
  repair?: boolean;
  repairProblem?: string | undefined;
}) {
  const controls = pluginSettings();
  const configuration = settings.configuration!;
  const { layers } = configuration.personal;
  const { settings: values, unsaved } = shownValues(settings, pluginId);
  const saved = savedSettings(configuration, pluginId);
  const inUse = Object.hasOwn(configuration.effective.plugins, pluginId) ? configuration.effective.plugins[pluginId]!.settings : {};
  const active = Object.hasOwn(inUse, key) ? inUse[key] : undefined;
  const locked = lockedSettingKeys(configuration, pluginId).includes(key);
  const suggested = suggestion !== undefined;
  const changed = Object.hasOwn(unsaved.settings, key) || unsaved.resets.includes(key);
  // The form can show where a suggestion came from even after the person edits back to that value.
  const formSuggestion = form && !Object.hasOwn(saved.settings, key)
    ? suggestion ?? (changed ? suggestedSettingValue(schema, user) : undefined)
    : undefined;
  const personal = isPersonal(layers, pluginId, key);
  // Undoing gives up what was typed. It does not take away a detail that the team requires, nor the suggestion for an empty one.
  const required = requiredSettingKeys(configuration, pluginId).includes(key);
  const undoesDraft = !unsaved.resetPlugin && (required || (!personal && suggestedSettingValue(schema, user) !== undefined));
  const problem = form?.problem ?? repairProblem;
  const conflicts = shownConflicts(settings, pluginId).filter((conflict) => conflict.setting === key);
  return (
    <SettingFieldRow
      settingKey={key}
      schema={schema}
      value={locked ? active : suggested ? suggestion : Object.hasOwn(values, key) ? values[key] : undefined}
      locked={locked}
      suggested={suggested}
      formSuggestion={formSuggestion}
      source={Object.hasOwn(saved.sources, key) ? saved.sources[key] : undefined}
      severalLayers={layers.length > 1}
      inUse={same(active, saved.settings[key]) ? null : { value: active }}
      unsaved={changed || unsaved.resetPlugin}
      conflicts={problem ? [{ code: "required", layerName: "", pluginId, setting: key, message: problem }] : repair ? conflicts.map(withoutSubject) : conflicts}
      form={form}
      disabled={disabled}
      onChange={(value, stage) => void controls.edit(pluginId, { settings: { [key]: value } }, { stage: form !== undefined || suggested || stage === true })}
      onClear={() => void controls.edit(pluginId, { resets: [key] }, { stage: form !== undefined || suggested })}
      onReset={Object.hasOwn(unsaved.settings, key) || (undoesDraft && changed) || (personal && !required && !unsaved.resets.includes(key) && !unsaved.resetPlugin)
        ? () => {
            if (undoesDraft) controls.undoDraftSetting(pluginId, key);
            else void controls.edit(pluginId, { resets: [key] });
          }
        : undefined}
    />
  );
}

/** Permissions in words. `allowed` says which ones the person has allowed. */
export function Permissions({ plugin, access, allowed }: { plugin: InstalledPlugin; access: readonly string[]; allowed: (name: string) => boolean }) {
  return (
    <ul className="space-y-2 text-sm">
      {access.map((name) => (
        <li key={name} className="flex items-start gap-2" data-kiroshi-access={name}>
          {allowed(name) ? <CheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" /> : <CircleDashedIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 wrap-anywhere">
            {accessText(name, plugin.pluginId, plugin.connections)}
            {allowed(name) ? null : <span className="sr-only"> (not allowed yet)</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Sends one change at a time and says while it is under way. */
export function useBusy(): readonly [busy: boolean, run: (task: () => Promise<unknown>) => void] {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = (task: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    void task().finally(() => {
      running.current = false;
      setBusy(false);
    });
  };
  return [busy, run];
}

/** A button whose change is under way keeps the focus, so it is not disabled. */
export const BUSY = "aria-disabled:cursor-default aria-disabled:opacity-64";

export const Problem = ({ children }: { children: string | undefined }) => (children ? <p role="alert" className="text-xs text-destructive-foreground">{children}</p> : null);
