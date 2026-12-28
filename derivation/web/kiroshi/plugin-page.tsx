// A plugin's page in Settings → Plugins: its switch, what it waits for, its settings and own settings
// sections, what it can do, and where it runs. The page belongs to Kiroshi, so a plugin that is off, not
// allowed, offline or broken stays configurable.
import { Link } from "@tanstack/react-router";
import { CheckIcon, CircleDashedIcon, PackageIcon, ServerIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { createSettingsSectionScope, type ContributionState, type RegisteredContribution, type UnavailableReason } from "../frontend-extensions/index.ts";
import type { LiveActivationState } from "./activation.ts";
import { useSuspendedContributions } from "./activation-react.ts";
import { useContributionFailures, type ContributionFailure } from "./contribution-failures.ts";
import { isPersonal } from "./personal-layers.ts";
import { accessText, placeName, placesOf, placeStatus, pluginRows, publisherOf, type Placement } from "./plugin-status.ts";
import { grantedRequired, lockedSettingKeys, missingAccess, needsRepair, savedSettings, settingsSnapshot, shownConflicts, shownValues, suggestedSettingValue, type ConfigurationView, type InstalledPlugin, type PluginSettingsState } from "./plugin-settings.ts";
import { useKiroshiRegistry } from "./registry.ts";
import { ConflictList, same, SettingFieldRow } from "./settings-fields.tsx";
import { Banner, leavePluginPage, PluginMark, pluginRoute, pluginSettings, RepairBanner } from "./settings-parts.tsx";
import { ContributionView } from "./ThreadContributions.tsx";

/** Permissions in words. `allowed` says which ones the person has allowed. */
function Permissions({ pluginId, access, allowed }: { pluginId: string; access: readonly string[]; allowed: (name: string) => boolean }) {
  return (
    <ul className="space-y-2 text-sm">
      {access.map((name) => (
        <li key={name} className="flex items-start gap-2" data-kiroshi-access={name}>
          {allowed(name) ? <CheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" /> : <CircleDashedIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
          <span className="min-w-0 wrap-anywhere">
            {accessText(name, pluginId)}
            {allowed(name) ? null : <span className="sr-only"> (not allowed yet)</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Sends one change at a time and says while it is under way. */
function useBusy(): readonly [busy: boolean, run: (task: () => Promise<void>) => void] {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = (task: () => Promise<void>) => {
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
const BUSY = "aria-disabled:cursor-default aria-disabled:opacity-64";

const Problem = ({ children }: { children: string | undefined }) => (children ? <p role="alert" className="text-xs text-destructive-foreground">{children}</p> : null);

/** Asks for the permissions the plugin requires and does not have. Those it has stay under "What it can do". */
function AccessRequest({ plugin, title, missing, disabled, error }: { plugin: InstalledPlugin; title: string; missing: readonly string[]; disabled: boolean; error: string | undefined }) {
  const [busy, run] = useBusy();
  const wants = missing.length < plugin.access.required.length ? `${title} ${plugin.version} also wants to` : `${title} wants to`;
  return (
    <SettingsSection title="Waiting for you" data-kiroshi-access-request="">
      <div className="space-y-3 px-3 py-4 sm:px-4">
        <h3 dir="auto" className="text-sm font-medium">{wants}</h3>
        <Permissions pluginId={plugin.pluginId} access={missing} allowed={() => true} />
        <div className="flex flex-wrap items-center gap-2">
          <Button className={BUSY} disabled={disabled} aria-disabled={busy || undefined} onClick={() => run(() => pluginSettings().setGrants(plugin.pluginId, missing, true))}>
            Allow
          </Button>
          <Button className={BUSY} variant="ghost" disabled={disabled} aria-disabled={busy || undefined} onClick={() => run(() => pluginSettings().edit(plugin.pluginId, { enabled: false }))}>
            Turn it off
          </Button>
        </div>
        <Problem>{error}</Problem>
      </div>
    </SettingsSection>
  );
}

/** The widgets and thread fields that stopped. They leave nothing where they would be. */
function StoppedParts({ failures }: { failures: readonly ContributionFailure[] }) {
  if (failures.length === 0) return null;
  // A widget can stop in two windows at once.
  const parts = [...new Map(failures.map((failure) => [failure.qualifiedId, failure])).values()];
  return (
    <Banner
      variant="warning"
      title="Some of what it adds to T3 Code does not work"
      action={
        <Button size="sm" variant="outline" onClick={() => failures.forEach(({ retry }) => retry())}>
          Try again
        </Button>
      }
      data-kiroshi-stopped-parts=""
    >
      <ul className="space-y-1">
        {parts.map(({ qualifiedId, title, message }) => (
          <li key={qualifiedId}>{`${title}: ${message}`}</li>
        ))}
      </ul>
    </Banner>
  );
}

function AccessSection({ plugin, asked, disabled, error }: { plugin: InstalledPlugin; asked: readonly string[]; disabled: boolean; error: string | undefined }) {
  const [busy, run] = useBusy();
  const required = plugin.access.required.filter((name) => !asked.includes(name));
  const granted = grantedRequired(plugin);
  const missing = missingAccess(plugin);
  const { optional } = plugin.access;
  if (required.length + optional.length === 0) return null;
  const change = (access: readonly string[], allow: boolean) => () => run(() => pluginSettings().setGrants(plugin.pluginId, access, allow));
  return (
    <SettingsSection title="What it can do" data-kiroshi-access-section="">
      {required.length > 0 ? (
        <div className="px-3 py-3 sm:px-4">
          <Permissions pluginId={plugin.pluginId} access={required} allowed={(name) => !missing.includes(name)} />
        </div>
      ) : null}
      {missing.length > asked.length ? (
        <SettingsRow
          title={granted.length > 0 ? "You have not allowed all of this yet" : "You have not allowed this yet"}
          description="Allow it now, and the plugin works as soon as you turn it on."
          control={
            <Button className={BUSY} size="sm" variant="outline" disabled={disabled} aria-disabled={busy || undefined} onClick={change(missing, true)}>
              Allow
            </Button>
          }
        />
      ) : null}
      {granted.length > 0 ? (
        <SettingsRow
          title="You allowed this"
          description="If you stop allowing it, the plugin stops for you."
          control={
            <Button className={BUSY} size="sm" variant="outline" disabled={disabled} aria-disabled={busy || undefined} onClick={change(granted, false)}>
              Stop allowing
            </Button>
          }
        />
      ) : null}
      {optional.map((name) => {
        const allowed = plugin.userGrants.includes(name);
        const label = accessText(name, plugin.pluginId);
        return (
          <SettingsRow
            key={name}
            title={label}
            description="Optional. The plugin works without it."
            data-kiroshi-access={name}
            control={
              <Button className={BUSY} size="sm" variant="outline" disabled={disabled} aria-disabled={busy || undefined} aria-label={`${allowed ? "Stop allowing" : "Allow"}: ${label}`} onClick={change([name], !allowed)}>
                {allowed ? "Stop allowing" : "Allow"}
              </Button>
            }
          />
        );
      })}
      {error ? <div className="px-3 py-3 sm:px-4"><Problem>{error}</Problem></div> : null}
    </SettingsSection>
  );
}

/** The version in use and every place it runs, with what stops it there. */
function AboutSection({ plugin, places, owner }: { plugin: InstalledPlugin; places: readonly Placement[]; owner: boolean }) {
  const publisher = publisherOf(plugin);
  return (
    <SettingsSection title="About" data-kiroshi-about="">
      <ul className="space-y-2.5 px-3 py-3 text-sm sm:px-4 [&>li]:flex [&>li]:items-start [&>li]:gap-2 [&_svg]:mt-0.5 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground">
        <li>
          <PackageIcon aria-hidden="true" />
          <span className="min-w-0 wrap-anywhere">{`Version ${plugin.version}${publisher ? `, by ${publisher}` : ""}`}</span>
        </li>
        {places.map((place) => {
          // A place reports a plugin that nobody trusts any more as one it is still installing.
          const status = plugin.trust.revokedAt === null ? placeStatus(place, owner) : { label: "Stopped", tone: "warning" as const, detail: undefined };
          const id = place.target.kind === "controller" ? "controller" : place.target.agentId;
          return (
            <li key={id} data-kiroshi-target={id}>
              <ServerIcon aria-hidden="true" />
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span dir="auto" className="min-w-0 wrap-anywhere">{`Runs on ${placeName(place)}`}</span>
                {status ? <Badge variant={status.tone}>{status.label}</Badge> : null}
                {status?.detail ? <span className="text-xs text-muted-foreground">{status.detail}</span> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </SettingsSection>
  );
}

/** Keeps the scope's identity while its content is the same, so a reload that changes nothing does not update the section. */
function useSectionScope(configuration: ConfigurationView, plugin: InstalledPlugin) {
  const content = JSON.stringify({
    pluginId: plugin.pluginId,
    settings: settingsSnapshot(configuration, plugin.pluginId),
    targets: plugin.assignedTargets.filter((entry) => entry.paired).map(({ target, status, reason }) => ({ target, status, reason })),
  });
  return useMemo(() => createSettingsSectionScope(JSON.parse(content)), [content]);
}

/** What to do about a settings section that cannot run, under its own title. */
const SECTION_UNAVAILABLE_TEXT: Readonly<Record<UnavailableReason, string>> = {
  "not-installed": "This shows once the plugin runs somewhere that you can use.",
  "plugin-disabled": "Turn the plugin on to use this.",
  "signed-out": "Sign in to Kiroshi to use this.",
  "grant-revoked": "Allow what the plugin wants to do to use this.",
  "server-unreachable": "This shows again once the plugin runs. The other settings still save.",
};
const PAUSED_TEXT = "Paused until Kiroshi answers.";

function whyUnavailable(reason: UnavailableReason, plugin: InstalledPlugin | undefined, activation: LiveActivationState): string {
  if (activation.status === "reconnecting") return PAUSED_TEXT;
  // The runtime also gives this reason when an owner no longer trusts the plugin.
  const stopped = reason === "grant-revoked" && plugin && missingAccess(plugin).length === 0;
  return SECTION_UNAVAILABLE_TEXT[stopped ? "server-unreachable" : reason];
}

function OwnSections({
  configuration,
  plugin,
  sections,
  onSectionStateChange,
}: {
  configuration: ConfigurationView;
  plugin: InstalledPlugin;
  sections: readonly RegisteredContribution<"settings-section">[];
  onSectionStateChange: (qualifiedId: string, state: ContributionState) => void;
}) {
  const scope = useSectionScope(configuration, plugin);
  const settingsCalls = useMemo(() => pluginSettings().hostCalls(plugin.pluginId), [plugin.pluginId]);
  return sections.map((section) => (
    <div key={section.qualifiedId} className="space-y-2 px-3 py-3 sm:px-4" data-kiroshi-settings-section={section.qualifiedId}>
      <h3 className="text-sm font-medium">{section.title}</h3>
      <ContributionView<"settings-section"> contribution={section} scope={scope} settingsCalls={settingsCalls} onStateChange={(next) => onSectionStateChange(section.qualifiedId, next)} />
    </div>
  ));
}

/** The plugin's declared settings, its own sections below them, and what is not saved yet. */
function SettingsOf({ pluginId, title, plugin, activation, settings, disabled }: { pluginId: string; title: string; plugin: InstalledPlugin | undefined; activation: LiveActivationState; settings: PluginSettingsState; disabled: boolean }) {
  const configuration = settings.configuration!;
  const controls = pluginSettings();
  const { settings: values, unsaved } = shownValues(settings, pluginId);
  const saved = savedSettings(configuration, pluginId);
  const inUse = Object.hasOwn(configuration.effective.plugins, pluginId) ? configuration.effective.plugins[pluginId]!.settings : {};
  const conflicts = shownConflicts(settings, pluginId);
  const draft = settings.drafts[pluginId];
  const layers = configuration.personal.layers;
  const fields = Object.entries(Object.hasOwn(configuration.schemas, pluginId) ? configuration.schemas[pluginId]!.settings : {});
  const together = needsRepair(configuration) && Object.keys(settings.drafts).length > 1;

  const lockedKeys = lockedSettingKeys(configuration, pluginId);
  // A plugin's own controls can't show a lock, so use the host's rows for sections that edit one.
  const sections = useKiroshiRegistry().contributions("settings-section").filter(
    (section) => section.pluginId === pluginId && !section.manages?.some((key) => lockedKeys.includes(key)),
  );
  const suspended = useSuspendedContributions("settings-section").filter((section) => section.pluginId === pluginId);
  const [sectionStatus, setSectionStatus] = useState<Readonly<Record<string, ContributionState["status"]>>>({});
  const onSectionStateChange = useCallback((qualifiedId: string, next: ContributionState) => {
    setSectionStatus((current) => (current[qualifiedId] === next.status ? current : { ...current, [qualifiedId]: next.status }));
  }, []);
  // A mounted section draws the settings it manages itself.
  const managed = new Set(sections.flatMap((section) => (sectionStatus[section.qualifiedId] === "mounted" ? (section.manages ?? []) : [])));
  const visible = fields.filter(([key]) => !managed.has(key));
  const suggestions = Object.fromEntries(visible.flatMap(([key, field]) => {
    if (lockedKeys.includes(key) || Object.hasOwn(values, key) || unsaved.resetPlugin || unsaved.resets.includes(key)) return [];
    const suggestion = suggestedSettingValue(field, activation.user);
    return suggestion === undefined ? [] : [[key, suggestion] as const];
  }));
  const hasSuggestions = Object.keys(suggestions).length > 0;
  // A field shows its own conflicts.
  const others = conflicts.filter((conflict) => !visible.some(([key]) => key === conflict.setting));
  const resettable = isPersonal(layers, pluginId) && !unsaved.resetPlugin;
  if (visible.length + sections.length + suspended.length + others.length === 0 && !resettable && !draft) return null;
  return (
    <SettingsSection title="Settings" data-kiroshi-settings-of={pluginId}>
      {visible.map(([key, field]) => {
        const locked = lockedKeys.includes(key);
        const active = Object.hasOwn(inUse, key) ? inUse[key] : undefined;
        const suggested = Object.hasOwn(suggestions, key);
        const value = Object.hasOwn(values, key) ? values[key] : undefined;
        const changed = Object.hasOwn(unsaved.settings, key) || unsaved.resets.includes(key);
        const personal = isPersonal(layers, pluginId, key);
        const canRestoreSuggestion = !personal && !unsaved.resetPlugin && suggestedSettingValue(field, activation.user) !== undefined;
        return (
          <SettingFieldRow
            key={key}
            settingKey={key}
            schema={field}
            value={locked ? active : suggested ? suggestions[key] : value}
            locked={locked}
            suggested={suggested}
            source={Object.hasOwn(saved.sources, key) ? saved.sources[key] : undefined}
            severalLayers={layers.length > 1}
            inUse={same(active, saved.settings[key]) ? null : { value: active }}
            unsaved={changed || unsaved.resetPlugin}
            conflicts={conflicts.filter((conflict) => conflict.setting === key)}
            disabled={disabled}
            onChange={(value, stage) => void controls.edit(pluginId, { settings: { [key]: value } }, { stage: suggested || stage === true })}
            onClear={() => void controls.edit(pluginId, { resets: [key] }, { stage: suggested })}
            onReset={Object.hasOwn(unsaved.settings, key) || (canRestoreSuggestion && changed) || (personal && !unsaved.resets.includes(key) && !unsaved.resetPlugin)
              ? () => {
                  if (canRestoreSuggestion) controls.undoDraftSetting(pluginId, key);
                  else void controls.edit(pluginId, { resets: [key] });
                }
              : undefined}
          />
        );
      })}
      {plugin && sections.length > 0 ? <OwnSections configuration={configuration} plugin={plugin} sections={sections} onSectionStateChange={onSectionStateChange} /> : null}
      {suspended.map((section) => (
        <SettingsRow key={section.qualifiedId} title={section.title} description={whyUnavailable(section.reason, plugin, activation)} data-kiroshi-unavailable={section.reason} />
      ))}
      {others.length > 0 ? <div className="px-3 py-3 sm:px-4"><ConflictList conflicts={others} /></div> : null}
      {resettable ? (
        <SettingsRow
          title="Your changes to this plugin"
          description="Go back to what your team chose, for the switch too."
          control={
            <Button size="sm" variant="outline" aria-label={`Reset ${title} to team defaults`} disabled={disabled} onClick={() => void controls.edit(pluginId, { resetPlugin: true })}>
              Reset to team defaults
            </Button>
          }
        />
      ) : null}
      {draft || hasSuggestions ? (
        <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4" data-kiroshi-draft={pluginId}>
          <p role="status" className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">
            {draft?.conflicts.length ? "Not saved. Change the marked settings, then save." : (draft?.message ?? (hasSuggestions ? "Save changes to keep the suggested details." : "These changes are not saved yet."))}
          </p>
          {draft ? (
            <Button size="sm" variant="outline" onClick={() => controls.discard(pluginId)}>
              Discard draft
            </Button>
          ) : null}
          <Button size="sm" disabled={disabled} onClick={() => void controls.save(pluginId, suggestions)}>
            {together ? "Save changes to all plugins" : "Save changes"}
          </Button>
        </div>
      ) : null}
    </SettingsSection>
  );
}

export function PluginPage({ pluginId, activation, settings }: { pluginId: string; activation: LiveActivationState; settings: PluginSettingsState }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const focused = useRef(false);
  const failures = useContributionFailures().filter((failure) => failure.pluginId === pluginId);
  const row = pluginRows(settings, activation, failures).find((entry) => entry.pluginId === pluginId);
  const { enabled, unsaved } = shownValues(settings, pluginId);
  const plugin = row?.plugin;
  // The request stands while the Controller does not answer, and its buttons wait for it.
  const inEffect = settings.configuration?.effective.plugins;
  const asked = plugin && inEffect && Object.hasOwn(inEffect, pluginId) && inEffect[pluginId]!.enabled ? missingAccess(plugin) : [];
  const waiting = asked.length > 0;
  const disabled = activation.status === "reconnecting";

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    return () => leavePluginPage(pluginId);
  }, [pluginId]);
  // Many buttons here are gone once their change is made. React reports no blur for them.
  useLayoutEffect(() => {
    if (focused.current && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  });

  if (!row) {
    return (
      <Banner
        variant="warning"
        title={`${pluginId} is not here any more`}
        action={
          <Button size="sm" variant="outline" render={<Link to={pluginRoute()} />}>
            See all plugins
          </Button>
        }
      />
    );
  }
  const { title, description, status } = row;
  const notSaved = unsaved.enabled !== undefined || unsaved.resetPlugin;
  const problem = settings.grantErrors[pluginId];
  return (
    <div className="flex flex-col gap-8" onFocus={() => (focused.current = true)} onBlur={() => (focused.current = false)}>
      <div className="flex flex-wrap items-start gap-x-3.5 gap-y-3 px-3 sm:px-4" data-kiroshi-plugin-page={pluginId}>
        <PluginMark title={title} large />
        <div className="min-w-0 flex-1 basis-40">
          <h1 ref={heading} tabIndex={-1} dir="auto" className="wrap-anywhere text-xl leading-snug font-semibold outline-none">{title}</h1>
          {description ? <p dir="auto" className="max-w-prose text-pretty text-sm text-muted-foreground">{description}</p> : null}
        </div>
        <div className="flex min-h-11 items-center gap-2.5 text-[13px] text-muted-foreground">
          <Switch aria-label={`Use ${title}`} disabled={disabled} checked={enabled} onCheckedChange={(checked) => void pluginSettings().edit(pluginId, { enabled: checked })} />
          <span>{`${enabled ? "On" : "Off"}${notSaved ? ", not saved yet" : ""}`}</span>
        </div>
      </div>
      <RepairBanner settings={settings} />
      {status.notice ? (
        <Banner variant="warning" title={status.notice.title} data-kiroshi-plugin-notice="">
          <p>{status.notice.text}</p>
        </Banner>
      ) : null}
      <StoppedParts failures={failures} />
      {plugin && waiting ? <AccessRequest plugin={plugin} title={title} missing={asked} disabled={disabled} error={problem} /> : null}
      <SettingsOf pluginId={pluginId} title={title} plugin={plugin} activation={activation} settings={settings} disabled={disabled} />
      {plugin ? <AccessSection plugin={plugin} asked={asked} disabled={disabled} error={waiting ? undefined : problem} /> : null}
      {plugin ? <AboutSection plugin={plugin} places={placesOf(plugin, activation.serverConnections)} owner={activation.user?.owner === true} /> : null}
    </div>
  );
}
