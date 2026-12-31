// A plugin's page in Settings → Plugins: its switch, what it waits for, its settings and own settings
// sections, what it can do, and where it runs. A required plugin that is not set up has a form instead of
// its settings. The page belongs to Kiroshi, so a plugin that is off, not allowed, offline or broken stays
// configurable.
import { Link } from "@tanstack/react-router";
import { LockIcon, PackageIcon, ServerIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { EXTENSION_POINTS, createSettingsSectionScope, type ContributionState, type RegisteredContribution, type UnavailableReason } from "../frontend-extensions/index.ts";
import type { LiveActivationState } from "./activation.ts";
import { setContributionVisible, useContributionVisibility, useSuspendedContributions } from "./activation-react.ts";
import { useContributionFailures, type ContributionFailure } from "./contribution-failures.ts";
import { isPersonal } from "./personal-layers.ts";
import { accessText, placeKey, placeName, placesOf, placeStatus, pluginRows, publisherOf, type Placement } from "./plugin-status.ts";
import { accountSuggestions, grantedRequired, lockedSettingKeys, missingAccess, needsRepair, needsSetup, settingsSnapshot, shownConflicts, shownValues, type ConfigurationView, type InstalledPlugin, type PluginSettingsState } from "./plugin-settings.ts";
import { PluginUpdateLink, useShowPluginUpdates } from "./plugin-updates.tsx";
import { useKiroshiRegistry } from "./registry.ts";
import { SetupForm } from "./required-setup.tsx";
import { ConflictList } from "./settings-fields.tsx";
import { Banner, BUSY, leavePluginPage, Permissions, PluginMark, pluginRoute, pluginSettings, PluginSetting, Problem, RepairBanner, useBusy } from "./settings-parts.tsx";
import { ContributionView } from "./ThreadContributions.tsx";

/** Asks for the permissions the plugin requires and does not have. Those it has stay under "What it can do". */
function AccessRequest({ plugin, title, missing, disabled, error }: { plugin: InstalledPlugin; title: string; missing: readonly string[]; disabled: boolean; error: string | undefined }) {
  const [busy, run] = useBusy();
  const wants = missing.length < plugin.access.required.length ? `${title} ${plugin.version} also wants to` : `${title} wants to`;
  return (
    <SettingsSection title="Waiting for you" data-kiroshi-access-request="">
      <div className="space-y-3 px-3 py-4 sm:px-4">
        <h3 dir="auto" className="text-sm font-medium">{wants}</h3>
        <Permissions plugin={plugin} access={missing} allowed={() => true} />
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
          <Permissions plugin={plugin} access={required} allowed={(name) => !missing.includes(name)} />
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
          description={plugin.setup ? "Your team requires this plugin. If you stop allowing it, you are asked to set it up again." : "If you stop allowing it, the plugin stops for you."}
          control={
            <Button className={BUSY} size="sm" variant="outline" disabled={disabled} aria-disabled={busy || undefined} onClick={change(granted, false)}>
              Stop allowing
            </Button>
          }
        />
      ) : null}
      {optional.map((name) => {
        const allowed = plugin.userGrants.includes(name);
        const label = accessText(name, plugin.pluginId, plugin.connections);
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
function AboutSection({ plugin, places, owner, showUpdates }: { plugin: InstalledPlugin; places: readonly Placement[]; owner: boolean; showUpdates: boolean }) {
  const publisher = publisherOf(plugin);
  return (
    <SettingsSection title="About" data-kiroshi-about="">
      <ul className="space-y-2.5 px-3 py-3 text-sm sm:px-4 [&>li]:flex [&>li]:items-start [&>li]:gap-2 [&>li>svg]:mt-0.5 [&>li>svg]:size-4 [&>li>svg]:shrink-0 [&>li>svg]:text-muted-foreground">
        <li>
          <PackageIcon aria-hidden="true" />
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="wrap-anywhere">{`Version ${plugin.version}${publisher ? `, by ${publisher}` : ""}`}</span>
            {showUpdates && plugin.update ? (
              <>
                <span className="wrap-anywhere text-muted-foreground">{`${plugin.update.version} is available.`}</span>
                <PluginUpdateLink pluginId={plugin.pluginId} />
              </>
            ) : null}
          </div>
        </li>
        {places.map((place) => {
          // A place reports a plugin that nobody trusts any more as one it is still installing.
          const status = plugin.trust.revokedAt === null ? placeStatus(place, owner) : { label: "Stopped", tone: "warning" as const, detail: undefined };
          const id = placeKey(place);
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
  const { unsaved } = shownValues(settings, pluginId);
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
  const suggestions = accountSuggestions(settings, pluginId, visible.map(([key]) => key), activation.user);
  const hasSuggestions = Object.keys(suggestions).length > 0;
  // A field shows its own conflicts.
  const others = conflicts.filter((conflict) => !visible.some(([key]) => key === conflict.setting));
  const resettable = isPersonal(layers, pluginId) && !unsaved.resetPlugin;
  if (visible.length + sections.length + suspended.length + others.length === 0 && !resettable && !draft) return null;
  return (
    <SettingsSection title="Settings" data-kiroshi-settings-of={pluginId}>
      {visible.map(([key, field]) => (
        <PluginSetting key={key} pluginId={pluginId} settingKey={key} schema={field} settings={settings} user={activation.user} suggestion={suggestions[key]} disabled={disabled} />
      ))}
      {plugin && sections.length > 0 ? <OwnSections configuration={configuration} plugin={plugin} sections={sections} onSectionStateChange={onSectionStateChange} /> : null}
      {suspended.map((section) => (
        <SettingsRow key={section.qualifiedId} title={section.title} description={whyUnavailable(section.reason, plugin, activation)} data-kiroshi-unavailable={section.reason} />
      ))}
      {others.length > 0 ? <div className="px-3 py-3 sm:px-4"><ConflictList conflicts={others} /></div> : null}
      {resettable ? (
        <SettingsRow
          title="Your changes to this plugin"
          description={plugin?.setup ? "Go back to what your team chose. The details you entered are removed." : "Go back to what your team chose, for the switch too."}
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

function PluginPlaces({ pluginId }: { pluginId: string }) {
  const registry = useKiroshiRegistry();
  const visible = useContributionVisibility();
  const places = EXTENSION_POINTS.flatMap((point) =>
    point === "sidebar-widget" || point === "settings-section" || point === "message-check"
      ? []
      : registry.contributions(point).filter((entry) => entry.pluginId === pluginId),
  );
  if (!places.length) return null;
  return (
    <SettingsSection title="Where it shows" description="On this computer only, like T3 Code’s own items.">
      {places.map((place) => (
        <SettingsRow
          key={place.qualifiedId}
          title={place.title}
          control={<Switch aria-label={place.title} checked={visible(place)} onCheckedChange={(checked) => setContributionVisible(place, checked)} />}
        />
      ))}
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
  const settingUp = needsSetup(plugin);
  /** How often the person has finished the form here. */
  const [finishes, setFinishes] = useState(0);
  // The request stands while the Controller does not answer, and its buttons wait for it.
  const inEffect = settings.configuration?.effective.plugins;
  const asked = plugin && inEffect && Object.hasOwn(inEffect, pluginId) && inEffect[pluginId]!.enabled ? missingAccess(plugin) : [];
  const waiting = asked.length > 0;
  const disabled = activation.status === "reconnecting";

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    return () => leavePluginPage(pluginId);
  }, [pluginId]);
  // The form's button is at the end of a page that says at its start that the plugin is set up.
  useEffect(() => {
    if (finishes > 0) heading.current?.scrollIntoView({ block: "center" });
  }, [finishes]);
  // Many buttons here are gone once their change is made. React reports no blur for them.
  useLayoutEffect(() => {
    if (focused.current && document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  });

  const showUpdates = useShowPluginUpdates(activation, settings);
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
        <PluginMark title={title} icon={plugin?.icon} large />
        <div className="min-w-0 flex-1 basis-40">
          <h1 ref={heading} tabIndex={-1} dir="auto" className="wrap-anywhere text-xl leading-snug font-semibold outline-none">{title}</h1>
          {description ? <p dir="auto" className="max-w-prose text-pretty text-sm text-muted-foreground">{description}</p> : null}
        </div>
        <div className="flex min-h-11 items-center gap-2.5 text-[13px] text-muted-foreground">
          {plugin?.setup ? (
            <>
              <LockIcon aria-hidden="true" className="size-3.5" />
              <span>Required by your team</span>
            </>
          ) : (
            <>
              <Switch aria-label={`Use ${title}`} disabled={disabled} checked={enabled} onCheckedChange={(checked) => void pluginSettings().edit(pluginId, { enabled: checked })} />
              <span>{`${enabled ? "On" : "Off"}${notSaved ? ", not saved yet" : ""}`}</span>
            </>
          )}
        </div>
      </div>
      {settingUp ? null : <RepairBanner settings={settings} />}
      {finishes > 0 && !settingUp ? (
        <Banner variant="success" title={`${title} is set up`} data-kiroshi-setup-finished="">
          {Object.values(settings.configuration?.schemas[pluginId]?.settings ?? {}).some(({ own }) => own) ? <p>You can change your details here at any time. They are the same on every computer you sign in from.</p> : null}
        </Banner>
      ) : null}
      {status.notice ? (
        <Banner variant="warning" title={status.notice.title} data-kiroshi-plugin-notice="">
          <p>{status.notice.text}</p>
        </Banner>
      ) : null}
      <StoppedParts failures={failures} />
      {plugin && settingUp ? (
        <SetupForm plugin={plugin} activation={activation} settings={settings} onFinished={() => setFinishes((count) => count + 1)}>
          <Button variant="ghost" render={<Link to={pluginRoute()} />}>
            Not now
          </Button>
        </SetupForm>
      ) : (
        <>
          {plugin && waiting ? <AccessRequest plugin={plugin} title={title} missing={asked} disabled={disabled} error={problem} /> : null}
          <SettingsOf pluginId={pluginId} title={title} plugin={plugin} activation={activation} settings={settings} disabled={disabled} />
        </>
      )}
      {enabled && !settingUp ? <PluginPlaces pluginId={pluginId} /> : null}
      {plugin ? <AccessSection plugin={plugin} asked={settingUp ? missingAccess(plugin) : asked} disabled={disabled} error={waiting || settingUp ? undefined : problem} /> : null}
      {plugin ? <AboutSection plugin={plugin} places={placesOf(plugin, activation.serverConnections)} owner={activation.user?.owner === true} showUpdates={showUpdates} /> : null}
    </div>
  );
}
