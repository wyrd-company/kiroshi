// A plugin's page in Settings → Plugins: its switch, what it waits for, its settings and own settings
// sections, what it can do, and where it runs. A required plugin that is not set up has a form instead of
// its settings. The page belongs to Kiroshi, so a plugin that is off, offline or broken stays
// configurable.
import { Link } from "@tanstack/react-router";
import { LockIcon, PackageIcon, ServerIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { EXTENSION_POINTS, createSettingsSectionScope, type ContributionState, type ExtensionPointId, type RegisteredContribution, type UnavailableReason } from "../frontend-extensions/index.ts";
import type { LiveActivationState } from "./activation.ts";
import { CONTROLLER_PAUSED, setContributionVisible, useContributionVisibility, useSuspendedContributions } from "./activation-react.ts";
import { useContributionFailures, type ContributionFailure } from "./contribution-failures.ts";
import { isPersonal } from "./personal-layers.ts";
import { useLines, placeKey, placeName, placesOf, placeStatus, pluginRows, publisherOf, type Placement } from "./plugin-status.ts";
import { accountSuggestions, lockedSettingKeys, needsRepair, needsSetup, problemsFor, settingsSnapshot, shownConflicts, shownValues, type ConfigurationView, type InstalledPlugin, type PluginSettingsState } from "./plugin-settings.ts";
import { PluginUpdateLink, useShowPluginUpdates } from "./plugin-updates.tsx";
import { useKiroshiRegistry } from "./registry.ts";
import { SetupForm } from "./required-setup.tsx";
import { ConflictList } from "./settings-fields.tsx";
import { Banner, useBusy, leavePluginPage, PluginMark, pluginRoute, pluginSettings, PluginSetting, RepairBanner } from "./settings-parts.tsx";
import { ContributionView } from "./ThreadContributions.tsx";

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

function PluginUses({ plugin }: { plugin: InstalledPlugin }) {
  const lines = useLines({ ...plugin, uses: plugin.uses ?? [] });
  if (!lines.length) return null;
  return (
    <SettingsSection title="What it uses">
      <ul className="space-y-2 px-3 py-3 text-sm wrap-anywhere sm:px-4">
        {lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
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
  "grant-revoked": "A service owner stopped this plugin.",
  "server-unreachable": "This shows again once the plugin runs. The other settings still save.",
};


function whyUnavailable(reason: UnavailableReason, activation: LiveActivationState): string {
  if (activation.status === "reconnecting") return CONTROLLER_PAUSED;
  return SECTION_UNAVAILABLE_TEXT[reason];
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
  // A refusal belongs to the checked values. Do not show it against a correction or a suggestion.
  const answer = draft?.setup ?? plugin?.setup;
  const changed = [...Object.keys(unsaved.settings), ...unsaved.resets, ...Object.keys(suggestions)];
  const { message, fields: messages } = problemsFor(answer, draft?.setup ? [] : changed);
  const general = draft?.setup || !draft ? message : undefined;
  const hidden = Object.entries(messages).filter(([key]) => !visible.some(([name]) => name === key));
  const [busy, run] = useBusy();
  const [retryError, setRetryError] = useState<string>();
  const retry = async () => {
    const same = controls.session();
    const error = await controls.retrySetup(pluginId);
    if (!same()) return;
    setRetryError(error);
    if (!error) await controls.reload();
  };
  const hasSuggestions = Object.keys(suggestions).length > 0;
  // A field shows its own conflicts.
  const others = conflicts.filter((conflict) => !visible.some(([key]) => key === conflict.setting));
  const resettable = isPersonal(layers, pluginId) && !unsaved.resetPlugin;
  if (visible.length + sections.length + suspended.length + others.length === 0 && !resettable && !draft && !general && !hidden.length && !answer?.unavailable) return null;
  return (
    <SettingsSection title="Settings" data-kiroshi-settings-of={pluginId}>
      {answer?.unavailable && !draft?.setup ? (
        <SettingsRow title={retryError ?? "The plugin did not answer"} control={<Button size="sm" variant="outline" disabled={disabled || busy} onClick={() => run(retry)}>{busy ? "Checking…" : "Try again"}</Button>} />
      ) : null}
      {general || hidden.length ? (
        <div role="alert" className="space-y-1 px-3 py-3 text-sm wrap-anywhere text-destructive-foreground sm:px-4">
          {general ? <p>{general}</p> : null}
          {hidden.map(([key, text]) => <p key={key}>{text}</p>)}
        </div>
      ) : null}
      {visible.map(([key, field]) => (
        <PluginSetting key={key} pluginId={pluginId} settingKey={key} schema={field} settings={settings} user={activation.user} suggestion={suggestions[key]} repairProblem={Object.hasOwn(messages, key) ? messages[key] : undefined} disabled={disabled} />
      ))}
      {plugin && sections.length > 0 ? <OwnSections configuration={configuration} plugin={plugin} sections={sections} onSectionStateChange={onSectionStateChange} /> : null}
      {suspended.map((section) => (
        <SettingsRow key={section.qualifiedId} title={section.title} description={whyUnavailable(section.reason, activation)} data-kiroshi-unavailable={section.reason} />
      ))}
      {others.length > 0 ? <div className="px-3 py-3 sm:px-4"><ConflictList conflicts={others} /></div> : null}
      {resettable ? (
        <SettingsRow
          title="Your changes to this plugin"
          description={plugin?.use === "required" ? "Go back to what your team chose. The details you entered are removed." : "Go back to what your team chose, for the switch too."}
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
            {draft?.setup?.unavailable ? "The plugin did not answer. Your changes are not saved." : draft?.conflicts.length ? "Not saved. Change the marked settings, then save." : ((draft?.setup ? undefined : draft?.message) ?? (hasSuggestions ? "Save changes to keep the suggested details." : "These changes are not saved yet."))}
          </p>
          {draft ? (
            <Button size="sm" variant="outline" onClick={() => controls.discard(pluginId)}>
              Discard draft
            </Button>
          ) : null}
          <Button size="sm" disabled={disabled} onClick={() => void controls.save(pluginId, suggestions)}>
            {draft?.setup?.unavailable ? "Try again" : together ? "Save changes to all plugins" : "Save changes"}
          </Button>
        </div>
      ) : null}
    </SettingsSection>
  );
}

/** Two places whose buttons usually have the same title, which is their tooltip, so the place names the switch. */
const BUTTON_PLACES: Partial<Record<ExtensionPointId, string>> = { "composer-button": "Message box", "cite-button": "Cite window" };
/** The other places, for a plugin that gives two of them the same title. */
const OTHER_PLACES: Partial<Record<ExtensionPointId, string>> = {
  "sidebar-page": "Sidebar",
  "thread-details-widget": "Thread details",
  "right-panel-tab": "Side panel",
  "thread-field": "Thread list",
  "message-action": "Messages",
  "composer-below": "Below the message box",
  "composer-above": "Above the message box",
  "thread-header": "Thread header",
  "thread-menu": "Thread menu",
  "group-menu": "Group menu",
  "thread-hover-widget": "Thread hover popup",
  "link-menu": "Link menu",
};

function placeTitle(place: RegisteredContribution<ExtensionPointId>, places: readonly RegisteredContribution<ExtensionPointId>[]): string {
  const name = BUTTON_PLACES[place.point];
  if (!name) return places.some((other) => other !== place && other.title === place.title && !BUTTON_PLACES[other.point]) ? `${OTHER_PLACES[place.point]}: ${place.title}` : place.title;
  return places.filter(({ point }) => point === place.point).length > 1 ? `${name}: ${place.title}` : name;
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
      {places.map((place) => {
        const title = placeTitle(place, places);
        return <SettingsRow key={place.qualifiedId} title={title} control={<Switch aria-label={title} checked={visible(place)} onCheckedChange={(checked) => setContributionVisible(place, checked)} />} />;
      })}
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
  return (
    <div className="flex flex-col gap-8" onFocus={() => (focused.current = true)} onBlur={() => (focused.current = false)}>
      <div className="flex flex-wrap items-start gap-x-3.5 gap-y-3 px-3 sm:px-4" data-kiroshi-plugin-page={pluginId}>
        <PluginMark title={title} icon={plugin?.icon} large />
        <div className="min-w-0 flex-1 basis-40">
          <h1 ref={heading} tabIndex={-1} dir="auto" className="wrap-anywhere text-xl leading-snug font-semibold outline-none">{title}</h1>
          {description ? <p dir="auto" className="max-w-prose wrap-anywhere text-pretty text-sm text-muted-foreground">{description}</p> : null}
        </div>
        <div className="flex min-h-10 items-center gap-2.5 text-[13px] text-muted-foreground">
          {plugin?.use === "required" ? (
            <>
              <LockIcon aria-hidden="true" className="size-3.5" />
              <span>Required by your team</span>
            </>
          ) : (
            <>
              <Switch aria-label={`Use ${title}`} disabled={disabled} checked={enabled} onCheckedChange={(checked) => void pluginSettings().edit(pluginId, { enabled: checked })} />
              {notSaved ? <span>Not saved yet</span> : null}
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
        <SetupForm plugin={plugin} activation={activation} settings={settings} everySetting onFinished={() => setFinishes((count) => count + 1)}>
          <Button variant="ghost" render={<Link to={pluginRoute()} />}>
            Not now
          </Button>
        </SetupForm>
      ) : (
        <SettingsOf pluginId={pluginId} title={title} plugin={plugin} activation={activation} settings={settings} disabled={disabled} />
      )}
      {enabled && !settingUp ? <PluginPlaces pluginId={pluginId} /> : null}
      {plugin ? <PluginUses plugin={plugin} /> : null}
      {plugin ? <AboutSection plugin={plugin} places={placesOf(plugin, activation.serverConnections)} owner={activation.user?.owner === true} showUpdates={showUpdates} /> : null}
    </div>
  );
}
