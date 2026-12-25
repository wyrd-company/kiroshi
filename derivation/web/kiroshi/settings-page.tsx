// Settings → Plugins: Kiroshi sign-in, hidden widgets, and a card for every plugin with its switch,
// permissions, targets, settings and own settings sections. The cards belong to Kiroshi, so a
// disabled, unapproved or offline plugin stays configurable. `KiroshiPluginsNavItem` renders
// nothing unless a Kiroshi service serves the page, which leaves stock Settings unchanged.
import { useLocation, useNavigate } from "@tanstack/react-router";
import { BlocksIcon, CircleAlertIcon, ExternalLinkIcon, InfoIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";

import { SettingResetButton, SettingsPageContainer, SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { Switch } from "../../components/ui/switch";
import { cn } from "../../lib/utils";
import { createSettingsSectionScope, type ContributionState, type UnavailableReason } from "../frontend-extensions/index.ts";
import { getKiroshiActivation, KIROSHI_PLUGINS_PATH, type LiveActivationState } from "./activation.ts";
import { useKiroshiActivationState, useSuspendedContributions } from "./activation-react.ts";
import { isPersonal } from "./personal-layers.ts";
import {
  configuredPlugins,
  createPluginSettings,
  missingAccess,
  needsRepair,
  savedSettings,
  settingsSnapshot,
  shownConflicts,
  shownValues,
  targetAvailability,
  type Conflict,
  type ConfigurationView,
  type InstalledPlugin,
  type PluginSettingsController,
  type PluginSettingsState,
} from "./plugin-settings.ts";
import { useKiroshiRegistry } from "./registry.ts";
import { ConflictList, same, SettingFieldRow, sourceLabel } from "./settings-fields.tsx";
import { ContributionView } from "./ThreadContributions.tsx";

export { KIROSHI_PLUGINS_PATH };

let controller: PluginSettingsController | null = null;
function pluginSettings(): PluginSettingsController {
  controller ??= createPluginSettings(getKiroshiActivation());
  return controller;
}

export function KiroshiPluginsNavItem({ labelHidden, onOpen }: { labelHidden: boolean; onOpen: () => void }) {
  const { config } = useKiroshiActivationState();
  const navigate = useNavigate();
  const active = useLocation({ select: (location) => location.pathname === KIROSHI_PLUGINS_PATH });
  if (config === null) return null;
  return (
    <div className="flex flex-col gap-1 max-md:border-t max-md:border-sidebar-border max-md:pt-4">
      <h3 id="kiroshi-settings-nav" className={cn("px-2 text-xs font-medium text-sidebar-muted-foreground/80", labelHidden && "max-md:sr-only")}>
        Kiroshi
      </h3>
      <div role="group" aria-labelledby="kiroshi-settings-nav">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              data-settings-section={KIROSHI_PLUGINS_PATH}
              aria-current={active ? "page" : undefined}
              isActive={active}
              onClick={() => {
                onOpen();
                // The route joins the tree when the router starts, so the generated route types do not list it.
                void navigate({ to: KIROSHI_PLUGINS_PATH as "/settings/about", hash: "", replace: true, hashScrollIntoView: false });
              }}
            >
              <BlocksIcon />
              <span className={cn("truncate", labelHidden && "max-md:sr-only")}>Plugins</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
    </div>
  );
}

function SignInCard({ state }: { state: LiveActivationState }) {
  const activation = getKiroshiActivation();
  const pending = state.status === "signing-in" ? state.pendingSignIn : null;
  const start = () => void activation.beginSignIn().catch(() => {});
  const error = state.lastError ? <span role="status" className="text-destructive-foreground">{state.lastError}</span> : null;
  return (
    <SettingsSection title="Kiroshi account" data-kiroshi-account-panel={pending ? "signing-in" : "signed-out"}>
      {pending ? (
        <SettingsRow
          title="Confirm sign-in in your browser"
          description="Enter this code on the confirmation page. This window finishes signing in on its own once you confirm."
          status={
            <a href={pending.authorizationUrl} target="_blank" rel="noopener noreferrer" className="underline">
              Open the sign-in page again
            </a>
          }
          control={
            <>
              <code className="text-base font-semibold tracking-wider" data-kiroshi-signin-code="">
                {pending.confirmationCode}
              </code>
              <Button size="sm" variant="outline" onClick={() => activation.cancelSignIn()}>
                Cancel
              </Button>
            </>
          }
        />
      ) : (
        <SettingsRow
          title="Sign in to use plugins"
          description="Your plugins and their settings load after you sign in. Chats, tools and every other setting work without it."
          status={error}
          control={
            <Button size="sm" data-kiroshi-signin-button="" onClick={start}>
              Sign in to Kiroshi
            </Button>
          }
        />
      )}
    </SettingsSection>
  );
}

function AccountCard({ state, settings }: { state: LiveActivationState; settings: PluginSettingsState }) {
  const activation = getKiroshiActivation();
  const user = state.user;
  const active = state.activePlugins.length;
  const hidden = state.hiddenContributions;
  const severalLayers = (settings.configuration?.personal.layers.length ?? 0) > 1;
  return (
    <SettingsSection title="Kiroshi account" data-kiroshi-account-panel={state.status}>
      <SettingsRow
        title={user?.name || user?.email || user?.userId || "Signed in"}
        description={`${active} active ${active === 1 ? "plugin" : "plugins"}`}
        control={
          <>
            <Button size="sm" variant="outline" onClick={() => void Promise.all([activation.refresh(), pluginSettings().reload()])}>
              Refresh
            </Button>
            <Button size="sm" variant="outline" onClick={() => void activation.signOut()}>
              Sign out
            </Button>
          </>
        }
      />
      {hidden.length > 0 ? (
        <SettingsRow
          title="Hidden widgets"
          description={`You hid ${hidden.length} plugin ${hidden.length === 1 ? "widget" : "widgets"}.`}
          control={
            <Button size="sm" variant="outline" onClick={() => hidden.forEach((id) => activation.showContribution(id))}>
              Show all
            </Button>
          }
        />
      ) : null}
      {state.config && (user?.owner || severalLayers) ? (
        <SettingsRow
          title="Kiroshi Controller"
          description={user?.owner ? "Install plugins, publish the team base and choose where plugins run." : "Add, reorder and edit your personal configuration layers."}
          control={
            <Button size="sm" variant="outline" render={<a href={new URL("/controller", state.config.origin).href} target="_blank" rel="noopener noreferrer" />}>
              Open <ExternalLinkIcon />
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}

function Banner({ variant, title, children, action }: { variant: "warning" | "info" | "error"; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    // The stock description colours fall below 4.5:1 on the tinted surfaces.
    <Alert variant={variant} role="status" className="[&_[data-slot=alert-description]]:text-foreground">
      {variant === "info" ? <InfoIcon /> : <CircleAlertIcon />}
      <AlertTitle>{title}</AlertTitle>
      {children ? <AlertDescription>{children}</AlertDescription> : null}
      {action ? <AlertAction>{action}</AlertAction> : null}
    </Alert>
  );
}

/** Conflicts named by plugin, for the banners above the cards. */
function NamedConflicts({ conflicts }: { conflicts: readonly Conflict[] }) {
  return (
    <ul className="space-y-1">
      {conflicts.map((conflict) => (
        <li key={`${conflict.pluginId ?? ""}:${conflict.setting ?? ""}:${conflict.message}`}>{conflict.message}</li>
      ))}
    </ul>
  );
}

function TimingBanners({ configuration }: { configuration: ConfigurationView }) {
  const { session, conflicts, pendingConflicts } = configuration;
  const activation = getKiroshiActivation();
  return (
    <>
      {session.updatePending ? (
        <Banner
          variant="info"
          title={`Team base revision ${session.latestBaseRevision} applies at your next sign-in`}
          action={
            <Button size="sm" variant="outline" onClick={() => void activation.signOut().then(() => activation.beginSignIn()).catch(() => {})}>
              Sign in again
            </Button>
          }
        >
          {pendingConflicts.length > 0 ? (
            <>
              <p>Some of your personal settings conflict with it:</p>
              <NamedConflicts conflicts={pendingConflicts} />
            </>
          ) : (
            <p>This session uses revision {session.activeBaseRevision}.</p>
          )}
        </Banner>
      ) : null}
      {needsRepair(configuration) ? (
        <Banner variant="warning" title="Some of your personal settings are not in use">
          <p>They conflict with the team base or an updated plugin, so your last valid settings stay active. Change or reset the marked settings, then save them together.</p>
          <NamedConflicts conflicts={conflicts} />
        </Banner>
      ) : null}
    </>
  );
}

const ACCESS_TEXT: Readonly<Record<string, string>> = {
  "config.read": "Read your settings for this plugin",
  "state.read": "Read what it saved for you",
  "state.write": "Save data for you",
  "shared.read": "Read data shared by everyone who uses this plugin here, including who last changed it",
  "shared.write": "Add, change and delete data shared by everyone who uses this plugin here, shown with your name",
  "thread.read": "Read the thread you use it in",
  "thread.command": "Act in the thread you use it in",
  "connection.call": "Call an external service",
  "plugin.invoke": "Run another plugin",
};

function accessText(access: string): string {
  const [name = access, scope] = access.split(/:(.*)/su);
  return `${ACCESS_TEXT[name] ?? name}${scope ? ` (${scope})` : ""}`;
}

function PermissionsRow({ plugin, error, disabled }: { plugin: InstalledPlugin; error: string | undefined; disabled: boolean }) {
  const entries = [...plugin.access.required.map((access) => ({ access, required: true })), ...plugin.access.optional.map((access) => ({ access, required: false }))];
  if (entries.length === 0) return null;
  return (
    <SettingsRow title="Permissions" description="What this plugin may do for you. Turning the plugin on or changing its settings never changes these.">
      <ul className="space-y-2 pt-3 pb-2">
        {entries.map(({ access, required }) => (
          <li key={access}>
            <label className="flex items-start gap-2 text-sm" data-kiroshi-grant={access}>
              <Checkbox className="mt-0.5" disabled={disabled} checked={plugin.userGrants.includes(access)} onCheckedChange={(checked) => void pluginSettings().setGrant(plugin.pluginId, access, checked)} />
              {/* The access name and badge move below an explanation that needs the whole width. */}
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span>{accessText(access)}</span>
                <span className="flex items-center gap-2">
                  <code className="text-xs text-muted-foreground">{access}</code>
                  <Badge variant={required ? "secondary" : "outline"}>{required ? "Required" : "Optional"}</Badge>
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {error ? <p role="alert" className="pb-2 text-xs text-destructive-foreground">{error}</p> : null}
    </SettingsRow>
  );
}

const INACTIVE_TEXT: Readonly<Record<string, string>> = {
  incompatible: "not compatible with this plugin version",
  exposure_unconfirmed: "waiting for the service owner to confirm access",
  agent_pending: "waiting for approval",
  agent_disconnected: "offline",
  agent_revoked: "revoked",
  server_unavailable: "its server cannot be reached",
  server_unconfirmed: "its server is not confirmed",
  server_changed: "its server changed identity",
  reconciling: "starting",
};

function TargetsRow({ plugin }: { plugin: InstalledPlugin }) {
  return (
    <SettingsRow title="Runs on" description={plugin.assignedTargets.length === 0 ? "No target. The service owner chooses where plugins run." : undefined}>
      {plugin.assignedTargets.length > 0 ? (
        <ul className="space-y-1.5 pt-2 pb-2 text-sm">
          {plugin.assignedTargets.map(({ target, status, reason, paired }) => (
            <li key={target.kind === "controller" ? "controller" : target.agentId} className="flex flex-wrap items-center gap-2" data-kiroshi-target={target.kind === "controller" ? "controller" : target.agentId}>
              <span>
                {target.kind === "controller"
                  ? "Kiroshi Controller"
                  : target.label && target.label !== target.agentId
                    ? target.label
                    : `Agent ${target.agentId}`}
              </span>
              {target.kind === "agent" && target.label && target.label !== target.agentId ? (
                <span className="text-xs text-muted-foreground">({target.agentId})</span>
              ) : null}
              <Badge variant={status === "active" ? "success" : "warning"}>{status === "active" ? "Active" : "Inactive"}</Badge>
              <span className="text-xs text-muted-foreground">{!paired ? "You have not paired its server" : status === "active" ? null : (INACTIVE_TEXT[reason ?? ""] ?? reason)}</span>
            </li>
          ))}
        </ul>
      ) : undefined}
    </SettingsRow>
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
  "not-installed": "The service owner has not assigned this plugin to a target.",
  "plugin-disabled": "Turn the plugin on to use this.",
  "signed-out": "Sign in to Kiroshi to use this.",
  "grant-revoked": "Approve the required permissions to use this.",
  "server-unreachable": "None of this plugin's targets can be reached. The settings above still save.",
};
const CANNOT_RUN_TEXT = "None of this plugin's targets can run it now. “Runs on” above says why. The settings above still save.";
const PAUSED_TEXT = "Paused until the Kiroshi service answers.";

function CustomSections({
  configuration,
  plugin,
  activation,
  onSectionStateChange,
}: {
  configuration: ConfigurationView;
  plugin: InstalledPlugin;
  activation: LiveActivationState;
  onSectionStateChange: (qualifiedId: string, state: ContributionState) => void;
}) {
  const { pluginId } = plugin;
  const sections = useKiroshiRegistry().contributions("settings-section").filter((section) => section.pluginId === pluginId);
  const suspended = useSuspendedContributions("settings-section").filter((section) => section.pluginId === pluginId);
  const scope = useSectionScope(configuration, plugin);
  const settingsCalls = useMemo(() => pluginSettings().hostCalls(pluginId), [pluginId]);
  // Before the bundle first loads, nothing says whether it has a settings section.
  const suspendedWhole = plugin.hasFrontend && activation.suspendedByPlugin[pluginId]?.reason === "server-unreachable";
  // Activation suspends for any inactive target; only the targets' own reasons say whether one is offline.
  const cannotRun = targetAvailability(plugin) === "unavailable";
  const explain = (reason: UnavailableReason) =>
    activation.status === "reconnecting" ? PAUSED_TEXT : reason === "server-unreachable" && cannotRun ? CANNOT_RUN_TEXT : SECTION_UNAVAILABLE_TEXT[reason];
  return (
    <>
      {sections.map((section) => (
        <div key={section.qualifiedId} className="space-y-2 px-3 py-3 sm:px-4" data-kiroshi-settings-section={section.qualifiedId}>
          <h3 className="text-sm font-medium">{section.title}</h3>
          <ContributionView<"settings-section">
            contribution={section}
            scope={scope}
            settingsCalls={settingsCalls}
            onStateChange={(next) => onSectionStateChange(section.qualifiedId, next)}
          />
        </div>
      ))}
      {suspended.map((section) => (
        <SettingsRow key={section.qualifiedId} title={section.title} description={explain(section.reason)} data-kiroshi-unavailable={section.reason} />
      ))}
      {suspendedWhole && sections.length === 0 && suspended.length === 0 ? (
        <SettingsRow title={cannotRun ? "Plugin unavailable" : "Plugin offline"} description={explain("server-unreachable")} data-kiroshi-unavailable="server-unreachable" />
      ) : null}
    </>
  );
}

/** What stops the plugin for this user first. Backend-only plugins have no frontend activation, so this reads the plugin itself. */
function availability(plugin: InstalledPlugin | undefined, enabled: boolean, activation: LiveActivationState): { readonly label: string; readonly variant: "success" | "warning" | "secondary" } {
  if (!plugin) return { label: "Not installed", variant: "warning" };
  if (!enabled) return { label: "Off", variant: "secondary" };
  if (missingAccess(plugin).length > 0) return { label: "Needs permission", variant: "warning" };
  const targets = targetAvailability(plugin);
  if (targets === "unassigned") return { label: "Not assigned", variant: "warning" };
  if (targets === "offline") return { label: "Offline", variant: "warning" };
  // No target able to run it, revoked trust, a missing dependency or an unreachable service.
  if (targets === "unavailable" || activation.suspendedByPlugin[plugin.pluginId]) return { label: "Unavailable", variant: "warning" };
  return { label: "On", variant: "success" };
}

function pluginTitle(configuration: ConfigurationView, pluginId: string): string {
  return (Object.hasOwn(configuration.schemas, pluginId) ? configuration.schemas[pluginId]!.title : undefined) ?? pluginId;
}

function PluginCard({ pluginId, settings, activation, disabled }: { pluginId: string; settings: PluginSettingsState; activation: LiveActivationState; disabled: boolean }) {
  const configuration = settings.configuration!;
  const plugin = settings.plugins.find((entry) => entry.pluginId === pluginId);
  const schema = Object.hasOwn(configuration.schemas, pluginId) ? configuration.schemas[pluginId] : undefined;
  const effective = Object.hasOwn(configuration.effective.plugins, pluginId) ? configuration.effective.plugins[pluginId] : undefined;
  const { enabled, settings: values, unsaved } = shownValues(settings, pluginId);
  const saved = savedSettings(configuration, pluginId);
  const conflicts = shownConflicts(settings, pluginId);
  const draft = settings.drafts[pluginId];
  const layers = configuration.personal.layers;
  const title = pluginTitle(configuration, pluginId);
  const fields = Object.entries(schema?.settings ?? {});
  const badge = availability(plugin, effective?.enabled ?? false, activation);
  const controls = pluginSettings();
  const together = needsRepair(configuration) && Object.keys(settings.drafts).length > 1;
  const sections = useKiroshiRegistry().contributions("settings-section").filter((section) => section.pluginId === pluginId);
  const [sectionStatus, setSectionStatus] = useState<Readonly<Record<string, ContributionState["status"]>>>({});
  const onSectionStateChange = useCallback((qualifiedId: string, next: ContributionState) => {
    setSectionStatus((current) => (current[qualifiedId] === next.status ? current : { ...current, [qualifiedId]: next.status }));
  }, []);
  const managedKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const section of sections) {
      if (sectionStatus[section.qualifiedId] !== "mounted") continue;
      for (const key of section.manages ?? []) keys.add(key);
    }
    return keys;
  }, [sections, sectionStatus]);
  const visibleFields = useMemo(() => fields.filter(([key]) => !managedKeys.has(key)), [fields, managedKeys]);
  return (
    <SettingsSection
      title={title}
      description={schema?.description}
      headerAction={<Badge variant={badge.variant}>{badge.label}</Badge>}
      data-kiroshi-plugin-card={pluginId}
    >
      <SettingsRow
        title="Enabled"
        description={plugin ? `${pluginId} ${plugin.version}` : `${pluginId}. Your configuration names this plugin, but it is not installed.`}
        status={
          <>
            <span data-kiroshi-setting-source="">{unsaved.enabled !== undefined || unsaved.resetPlugin ? "Not saved yet" : sourceLabel(effective?.provenance.enabled)}</span>
            {/* Conflicts a field below shows are not repeated here. */}
            <ConflictList conflicts={conflicts.filter((conflict) => !fields.some(([key]) => key === conflict.setting))} />
          </>
        }
        resetAction={
          isPersonal(layers, pluginId) && !unsaved.resetPlugin ? (
            <SettingResetButton ariaLabel={`Reset ${title} to team defaults`} tooltip="Reset to team defaults" disabled={disabled} onClick={() => void controls.edit(pluginId, { resetPlugin: true })} />
          ) : null
        }
        control={<Switch aria-label={`Enable ${title}`} disabled={disabled} checked={enabled} onCheckedChange={(checked) => void controls.edit(pluginId, { enabled: checked })} />}
      />
      {plugin ? <PermissionsRow plugin={plugin} error={settings.grantErrors[pluginId]} disabled={disabled} /> : null}
      {plugin ? <TargetsRow plugin={plugin} /> : null}
      {visibleFields.map(([key, field]) => {
        const active = effective?.settings[key];
        const changed = Object.hasOwn(unsaved.settings, key) || unsaved.resets.includes(key);
        return (
          <SettingFieldRow
            key={key}
            settingKey={key}
            schema={field}
            value={values[key]}
            source={Object.hasOwn(saved.sources, key) ? saved.sources[key] : undefined}
            inUse={same(active, saved.settings[key]) ? null : { value: active }}
            unsaved={changed || unsaved.resetPlugin}
            conflicts={conflicts.filter((conflict) => conflict.setting === key)}
            disabled={disabled}
            onChange={(value) => void controls.edit(pluginId, { settings: { [key]: value } })}
            onReset={
              Object.hasOwn(unsaved.settings, key) || (isPersonal(layers, pluginId, key) && !unsaved.resets.includes(key) && !unsaved.resetPlugin)
                ? () => void controls.edit(pluginId, { resets: [key] })
                : undefined
            }
          />
        );
      })}
      {draft ? (
        <div className="flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4" data-kiroshi-draft={pluginId}>
          <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
            {draft.conflicts.length > 0 ? "Not saved. Change the marked settings, then save." : (draft.message ?? "These changes are not saved yet.")}
          </p>
          <Button size="sm" variant="outline" onClick={() => controls.discard(pluginId)}>
            Discard draft
          </Button>
          <Button size="sm" disabled={disabled} onClick={() => void controls.save(pluginId)}>
            {together ? "Save changes to all plugins" : "Save changes"}
          </Button>
        </div>
      ) : null}
      {plugin ? <CustomSections configuration={configuration} plugin={plugin} activation={activation} onSectionStateChange={onSectionStateChange} /> : null}
    </SettingsSection>
  );
}

function focusedPluginFromHash(hash: string): string | null {
  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!trimmed.startsWith("plugin=")) return null;
  try {
    const id = decodeURIComponent(trimmed.slice("plugin=".length));
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

function SignedIn({ activation }: { activation: LiveActivationState }) {
  const settingsController = pluginSettings();
  const settings = useSyncExternalStore(settingsController.subscribe, settingsController.getState, settingsController.getState);
  useEffect(() => settingsController.follow(), [settingsController]);
  const hash = useLocation({ select: (location) => location.hash });
  const focusedPluginId = focusedPluginFromHash(hash);
  const { configuration, plugins, error } = settings;
  useEffect(() => {
    if (!focusedPluginId || configuration === null || typeof document === "undefined") return;
    const cards = document.querySelectorAll<HTMLElement>("[data-kiroshi-plugin-card]");
    const card = [...cards].find((element) => element.getAttribute("data-kiroshi-plugin-card") === focusedPluginId);
    if (!card) return;
    card.scrollIntoView?.({ block: "start", behavior: "smooth" });
    if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "-1");
    card.focus();
  }, [focusedPluginId, configuration !== null]);
  const unreachable = activation.status === "reconnecting";
  const retry = () => void Promise.all([getKiroshiActivation().refresh(), settingsController.reload()]);
  const titleOf = (pluginId: string) => pluginTitle(configuration!, pluginId);
  const pluginIds =
    configuration === null
      ? []
      : [...new Set([...plugins.map((plugin) => plugin.pluginId), ...configuredPlugins(configuration)])].sort((a, b) => titleOf(a).localeCompare(titleOf(b)) || a.localeCompare(b));
  const retryButton = (
    <Button size="sm" variant="outline" onClick={retry}>
      Retry
    </Button>
  );
  return (
    <>
      {unreachable ? (
        <Banner variant="warning" title="Reconnecting to the Kiroshi service" action={retryButton}>
          <p>Plugins are paused and their settings cannot change until it answers. Everything else in Settings still works.</p>
        </Banner>
      ) : error ? (
        <Banner variant="error" title="Plugin settings could not be loaded" action={retryButton}>
          <p>{error}</p>
        </Banner>
      ) : null}
      {configuration ? <TimingBanners configuration={configuration} /> : null}
      <AccountCard state={activation} settings={settings} />
      {configuration === null && !error && !unreachable ? <p role="status" className="px-3 text-sm text-muted-foreground sm:px-4">Loading plugins…</p> : null}
      {configuration !== null && plugins.length === 0 ? (
        <SettingsSection title="Plugins" data-kiroshi-no-plugins="">
          <SettingsRow title="No plugins are installed" description="A plugin appears here once the service owner installs it on the Kiroshi Controller." />
        </SettingsSection>
      ) : null}
      {pluginIds.map((pluginId) => (
        <PluginCard key={pluginId} pluginId={pluginId} settings={settings} activation={activation} disabled={unreachable} />
      ))}
    </>
  );
}

export function KiroshiPluginsSettingsPage() {
  const activation = useKiroshiActivationState();
  return (
    <SettingsPageContainer>
      {activation.config === null ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">Plugins need a Kiroshi service, and this app is not served by one.</p>
      ) : activation.status === "signed-in" || activation.status === "reconnecting" ? (
        <SignedIn activation={activation} />
      ) : (
        <SignInCard state={activation} />
      )}
    </SettingsPageContainer>
  );
}
