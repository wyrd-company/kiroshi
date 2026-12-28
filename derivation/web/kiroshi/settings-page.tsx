// Settings → Plugins: signing in, the list of plugins with the state of each, and the account. Each plugin
// has a page of its own in plugin-page.tsx. `KiroshiPluginsNavItem` renders nothing unless a Kiroshi
// service serves the page, which leaves stock Settings unchanged.
import { Link, useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { BlocksIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { SettingsPageContainer, SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { WorkspaceBreadcrumbItem, WorkspaceBreadcrumbSeparator } from "../../components/WorkspaceBreadcrumb";
import { cn } from "../../lib/utils";
import { getKiroshiActivation, KIROSHI_PLUGINS_PATH, type LiveActivationState } from "./activation.ts";
import { useKiroshiActivationState } from "./activation-react.ts";
import { useContributionFailures } from "./contribution-failures.ts";
import { PluginPage } from "./plugin-page.tsx";
import { pluginRows, pluginTitle, type PluginRow } from "./plugin-status.ts";
import type { PluginSettingsState } from "./plugin-settings.ts";
import { PluginUpdateNotice, useShowPluginUpdates } from "./plugin-updates.tsx";
import { Banner, controllerPage, PluginMark, pluginRoute, pluginSettings, RepairBanner, takeReturningPlugin, usePluginSettings } from "./settings-parts.tsx";
import { SignInCard } from "./sign-in.tsx";

/** The plugin whose page an address names. A plugin ID has no character that an address changes. */
const pluginIdIn = (pathname: string): string | null => (pathname.startsWith(`${KIROSHI_PLUGINS_PATH}/`) ? pathname.slice(KIROSHI_PLUGINS_PATH.length + 1) : null);

export function KiroshiPluginsNavItem({ labelHidden, onOpen }: { labelHidden: boolean; onOpen: () => void }) {
  const activation = useKiroshiActivationState();
  const settings = usePluginSettings();
  const navigate = useNavigate();
  const active = useLocation({ select: ({ pathname }) => pathname === KIROSHI_PLUGINS_PATH || pluginIdIn(pathname) !== null });
  if (activation.config === null) return null;
  const waiting = pluginRows(settings, activation).some(({ status }) => status.needsPerson);
  return (
    <div className="flex flex-col gap-1 max-md:border-t max-md:border-sidebar-border max-md:pt-4">
      <h3 id="kiroshi-settings-nav" className={cn("px-2 text-xs font-medium text-sidebar-muted-foreground/80", labelHidden && "max-md:sr-only")}>
        Kiroshi
      </h3>
      <div role="group" aria-labelledby="kiroshi-settings-nav">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              className="relative"
              data-settings-section={KIROSHI_PLUGINS_PATH}
              aria-current={active ? "page" : undefined}
              isActive={active}
              onClick={() => {
                onOpen();
                void navigate({ to: pluginRoute(), hash: "", replace: true, hashScrollIntoView: false });
              }}
            >
              <BlocksIcon />
              <span className={cn("truncate", labelHidden && "max-md:sr-only")}>Plugins</span>
              {waiting ? (
                <span title="Something needs you" className={cn("ms-auto size-2 shrink-0 rounded-full bg-warning", labelHidden && "max-md:absolute max-md:end-1 max-md:top-1")} data-kiroshi-needs-person="">
                  <span className="sr-only">Something needs you</span>
                </span>
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
    </div>
  );
}

/** Where a plugin's page is, in the Settings header, with the way back to the list. */
export function KiroshiPluginBreadcrumb({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { configuration } = usePluginSettings();
  const pluginId = pluginIdIn(pathname);
  if (pluginId === null) return children;
  return (
    <>
      <WorkspaceBreadcrumbItem>Settings</WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      <WorkspaceBreadcrumbItem>
        <Link to={pluginRoute()} className="rounded-sm transition-colors hover:text-foreground hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
          Plugins
        </Link>
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      <WorkspaceBreadcrumbItem current>
        <span dir="auto" className="truncate">{configuration ? pluginTitle(configuration, pluginId) : pluginId}</span>
      </WorkspaceBreadcrumbItem>
    </>
  );
}

function AccountCard({ activation, settings }: { activation: LiveActivationState; settings: PluginSettingsState }) {
  const kiroshi = getKiroshiActivation();
  const { user, hiddenContributions: hidden } = activation;
  const layers = settings.configuration?.personal.layers.length ?? 0;
  return (
    <SettingsSection title="Account" data-kiroshi-account-panel={activation.status}>
      <SettingsRow
        title={user?.name || user?.email || user?.userId || "Signed in"}
        description={[user?.name ? user.email : null, user?.owner ? "Owner of this Kiroshi" : null].filter(Boolean).join(" · ") || undefined}
        control={
          <Button size="sm" variant="outline" onClick={() => void kiroshi.signOut()}>
            Sign out
          </Button>
        }
      />
      {hidden.length > 0 ? (
        <SettingsRow
          title="Hidden widgets"
          description={`You hid ${hidden.length} plugin ${hidden.length === 1 ? "widget" : "widgets"}.`}
          control={
            <Button size="sm" variant="outline" onClick={() => hidden.forEach((id) => kiroshi.showContribution(id))}>
              Show all
            </Button>
          }
        />
      ) : null}
      {layers > 1 ? (
        <SettingsRow
          title="My layers"
          description={`You keep ${layers} of them. Add, order and edit them on Kiroshi's own page.`}
          control={
            <Button size="sm" variant="outline" render={<a href={controllerPage("/advanced/personal")} target="_blank" rel="noopener noreferrer" />}>
              Open <ExternalLinkIcon />
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}

function ListedPlugin({ row: { pluginId, title, description, status, plugin }, showUpdates }: { row: PluginRow; showUpdates: boolean }) {
  const { action = "Settings" } = status;
  return (
    <div className="@container/plugin-row" data-kiroshi-plugin={pluginId}>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3.5 gap-y-1.5 px-3 py-3 sm:px-4 @min-[32rem]/plugin-row:grid-cols-[auto_minmax(0,1fr)_auto_5.25rem]">
        <PluginMark title={title} />
        <div className="min-w-0">
          <h3 dir="auto" className="truncate text-sm font-medium">{title}</h3>
          <p className={cn("text-pretty text-[13px] leading-normal", status.needsPerson ? "text-foreground" : "text-muted-foreground")}>{status.problem ?? description}</p>
        </div>
        <div className="col-start-2 row-start-2 flex flex-wrap gap-1.5 @min-[32rem]/plugin-row:col-start-3 @min-[32rem]/plugin-row:row-start-1">
          {showUpdates && plugin?.update ? <Badge variant="info">Update</Badge> : null}
          <Badge variant={status.tone}>{status.label}</Badge>
        </div>
        <div className="col-start-3 row-start-1 flex justify-end @min-[32rem]/plugin-row:col-start-4">
          <Button size="sm" variant={status.needsPerson ? "default" : "outline"} render={<Link to={pluginRoute(pluginId)} aria-label={`${action}: ${title}`} data-kiroshi-open-plugin={pluginId} />}>
            {action}
          </Button>
        </div>
      </div>
    </div>
  );
}

function PluginList({ activation, settings }: { activation: LiveActivationState; settings: PluginSettingsState }) {
  const owner = activation.user?.owner === true;
  const showUpdates = useShowPluginUpdates(activation, settings);
  const rows = pluginRows(settings, activation, useContributionFailures());
  // Coming back from a plugin's page, the focus is on that plugin again.
  useEffect(() => {
    const pluginId = takeReturningPlugin();
    if (pluginId !== null) document.querySelector<HTMLElement>(`[data-kiroshi-open-plugin="${CSS.escape(pluginId)}"]`)?.focus();
  }, []);
  return (
    <>
      <RepairBanner settings={settings} />
      <PluginUpdateNotice activation={activation} settings={settings} />
      {settings.configuration !== null ? (
        <SettingsSection
          title="Plugins"
          headerAction={
            owner ? (
              <Button size="sm" variant="outline" render={<a href={controllerPage()} target="_blank" rel="noopener noreferrer" />}>
                Manage plugins <ExternalLinkIcon />
              </Button>
            ) : null
          }
          data-kiroshi-plugin-list=""
        >
          {rows.length === 0 ? (
            <SettingsRow
              title="No plugins yet"
              description={owner ? "Add one, and it shows up here for everyone who signs in." : "Plugins show up here once a service owner adds them."}
              control={
                owner ? (
                  <Button size="sm" render={<a href={controllerPage("/plugins/add")} target="_blank" rel="noopener noreferrer" />}>
                    Add plugin <ExternalLinkIcon />
                  </Button>
                ) : undefined
              }
            />
          ) : (
            rows.map((row) => <ListedPlugin key={row.pluginId} row={row} showUpdates={showUpdates} />)
          )}
        </SettingsSection>
      ) : null}
      <AccountCard activation={activation} settings={settings} />
    </>
  );
}

function SignedIn({ activation, pluginId }: { activation: LiveActivationState; pluginId: string | undefined }) {
  const settings = usePluginSettings();
  const unreachable = activation.status === "reconnecting";
  const retry = (
    <Button size="sm" variant="outline" onClick={() => void Promise.all([getKiroshiActivation().refresh(), pluginSettings().reload()])}>
      Try again
    </Button>
  );
  return (
    <>
      {unreachable ? (
        <Banner variant="warning" title="Kiroshi does not answer" action={retry}>
          <p>Plugins are paused and their settings cannot change until it does. Everything else in T3 Code works.</p>
        </Banner>
      ) : settings.error ? (
        <Banner variant="error" title="The plugins could not be loaded" action={retry}>
          <p>{settings.error}</p>
        </Banner>
      ) : null}
      {settings.configuration === null && !settings.error && !unreachable ? <Loading /> : null}
      {pluginId === undefined ? <PluginList activation={activation} settings={settings} /> : settings.configuration !== null ? <PluginPage key={pluginId} pluginId={pluginId} activation={activation} settings={settings} /> : null}
    </>
  );
}

const Loading = () => (
  <p role="status" className="px-3 text-sm text-muted-foreground sm:px-4">
    Loading plugins…
  </p>
);

/** The list, or the page of the plugin that the address names. */
export function KiroshiPluginsSettingsPage() {
  const activation = useKiroshiActivationState();
  // The page stays while the next one loads, so it reads its own route and not the window's address.
  const { pluginId } = useParams({ strict: false }) as { pluginId?: string };
  return (
    // The router keeps this component between its two routes. Each page starts at its top all the same.
    // Packages bring their own text, and an address in it breaks before it runs over a control.
    <SettingsPageContainer key={pluginId ?? ""} className="wrap-break-word">
      {activation.config === null ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">Plugins need a Kiroshi service, and this app is not served by one.</p>
      ) : activation.status === "signed-in" || activation.status === "reconnecting" ? (
        <SignedIn activation={activation} pluginId={pluginId} />
      ) : activation.status === "idle" ? (
        <Loading />
      ) : (
        <SignInCard state={activation} />
      )}
    </SettingsPageContainer>
  );
}
