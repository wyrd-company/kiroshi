import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation, useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  createScope,
  hostView,
  pageHref,
  parsePageHref,
  type ContributionState,
  type HostedView,
  type HostByPoint,
  type RegisteredContribution,
  type ScopeByPoint,
  type SidebarWidgetScope,
  type ProjectRef,
  type ThreadRef,
  type UnavailableReason,
} from "../frontend-extensions/index.ts";
import { getKiroshiActivation, pluginSettingsHref, type SuspendedContributionNotice } from "../host/activation.ts";
import {
  useContributionHostBridge,
  useKiroshiActivationState,
  usePluginSuspensionReason,
  useSuspendedContributions,
} from "../host/activation-react.ts";
import { useKiroshiRegistry } from "../host/registry.ts";
import { SidebarInset, SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { isElectron } from "../../env";
import { readThreadShell, useQuietThreadShell } from "../../state/entities";

type Point = "sidebar-widget" | "sidebar-page";

const failureText = {
  "mount-failed": "Could not open the contribution.",
  "mount-timeout": "The contribution took too long to open.",
  "update-failed": "Could not update the contribution.",
  "invalid-field-value": "The field returned an invalid value.",
  reported: "The contribution reported a problem.",
};

export function contributionMessage(state: ContributionState): string | null {
  if (state.status === "failed") return state.message ?? failureText[state.code];
  if (state.status === "mounting") return "Loading…";
  if (state.status !== "unavailable") return null;
  return {
    "not-installed": "This contribution is not installed.",
    "plugin-disabled": "This plugin is disabled.",
    "signed-out": "Sign in to Kiroshi to use this contribution.",
    "grant-revoked": "This contribution’s access was revoked.",
    "server-unreachable": "The server for this contribution is unavailable.",
  }[state.reason];
}

function useContributionNavigation(pluginId: string, closeMobile?: () => void) {
  const router = useRouter();
  const registry = useKiroshiRegistry();
  const openThread = (thread: ThreadRef) => {
    const ref = scopeThreadRef(EnvironmentId.make(thread.environmentId), ThreadId.make(thread.threadId));
    if (!readThreadShell(ref)) return;
    closeMobile?.();
    void router.navigate({ to: "/$environmentId/$threadId", params: ref });
  };
  const openPage: HostByPoint["sidebar-widget"]["openPage"] = (pageId, location) => {
    if (!registry.find("sidebar-page", pluginId, pageId)) return;
    closeMobile?.();
    void router.navigate({ href: pageHref(pluginId, pageId, location) });
  };
  const openSettings: NonNullable<HostByPoint["sidebar-widget"]["openSettings"]> = () => {
    closeMobile?.();
    void router.navigate({ href: pluginSettingsHref(pluginId) });
  };
  return { openThread, openPage, openSettings };
}

function MountedView<P extends Point>({ contribution, scope, host, focusOnOpen, restoreFocus }: {
  readonly contribution: RegisteredContribution<P>;
  readonly scope: ScopeByPoint[P];
  readonly host: HostByPoint[P];
  readonly focusOnOpen?: boolean;
  readonly restoreFocus: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const instance = useRef<HostedView<P> | null>(null);
  const [state, setState] = useState<ContributionState>({ status: "mounting" });
  const suspendedReason = usePluginSuspensionReason(contribution.pluginId);
  const shouldFocus = useRef(focusOnOpen === true);
  const focusNotice = useRef(false);
  const latest = useRef({ scope, host, restoreFocus, suspendedReason });
  useLayoutEffect(() => {
    latest.current = { scope, host, restoreFocus, suspendedReason };
  });
  useLayoutEffect(() => {
    if (!container.current) return;
    let disposing = false;
    const owner = hostView<P>(contribution, {
      element: container.current,
      scope: latest.current.scope,
      // A mounted plugin can call the current navigation handlers after a router or registry update.
      host: new Proxy(latest.current.host, {
        get(_target, key) {
          return Reflect.get(latest.current.host, key);
        },
      }),
      onStateChange: (next) => {
        if (!disposing) setState(next);
      },
      onFocusLeave: () => {
        if (disposing) latest.current.restoreFocus();
        else focusNotice.current = true;
      },
    });
    if (latest.current.suspendedReason !== null) owner.suspend(latest.current.suspendedReason);
    instance.current = owner;
    return () => {
      disposing = true;
      owner.dispose();
      instance.current = null;
    };
  }, [contribution]);
  useLayoutEffect(() => {
    const owner = instance.current;
    if (!owner) return;
    if (suspendedReason !== null) {
      if (owner.state.status !== "unavailable" || owner.state.reason !== suspendedReason) {
        owner.suspend(suspendedReason);
      }
    } else if (owner.state.status === "unavailable") {
      owner.resume();
    }
  }, [suspendedReason]);
  useEffect(() => {
    if (instance.current?.scope !== scope) instance.current?.update(scope);
  }, [scope]);
  useLayoutEffect(() => {
    if (state.status === "mounting") return;
    if (focusNotice.current || shouldFocus.current) {
      if (state.status === "mounted") instance.current?.focus();
      else notice.current?.focus();
    }
    focusNotice.current = false;
    shouldFocus.current = false;
  }, [state]);

  const message = contributionMessage(state);
  return (
    <div data-kiroshi-contribution={contribution.qualifiedId}>
      <div ref={container} />
      {message ? (
        <div ref={notice} tabIndex={-1} role="status" className="px-2 py-1 text-sm">
          {message}
          {state.status === "failed" ? (
            <button type="button" className="ml-2 min-h-6 underline" onClick={() => {
              shouldFocus.current = focusOnOpen === true || Boolean(notice.current?.contains(document.activeElement));
              instance.current?.retry();
            }}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SidebarWidget({ contribution, scope, restoreFocus, closeMobile, onHide }: {
  readonly contribution: RegisteredContribution<"sidebar-widget">;
  readonly scope: SidebarWidgetScope;
  readonly restoreFocus: () => void;
  readonly closeMobile: () => void;
  readonly onHide: () => void;
}) {
  const navigation = useContributionNavigation(contribution.pluginId, closeMobile);
  const hostBridge = useContributionHostBridge(contribution.pluginId, closeMobile);
  return (
    <section aria-label={contribution.title} data-kiroshi-sidebar-widget={contribution.qualifiedId}>
      <MountedView<"sidebar-widget">
        contribution={contribution}
        scope={scope}
        host={{ ...navigation, ...hostBridge, reportError: () => {} }}
        restoreFocus={restoreFocus}
      />
      <button
        type="button"
        className="px-2 text-xs text-sidebar-muted-foreground underline"
        aria-label={`Hide ${contribution.title}`}
        onClick={onHide}
      >
        Hide widget
      </button>
    </section>
  );
}

function focusStockSidebar(owner: HTMLElement | null): void {
  // The sidebar survives page visits and registry changes.
  owner?.closest('[data-sidebar="sidebar"]')?.querySelector<HTMLElement>('[data-slot="sidebar-content"] input')?.focus();
}

type SidebarRegionProps = {
  readonly activeThread: ScopedThreadRef | null;
  readonly draftProject: ProjectRef | null;
  readonly closeMobile: () => void;
};

export function KiroshiSidebarRegion(props: SidebarRegionProps) {
  const registry = useKiroshiRegistry();
  const widgets = registry.contributions("sidebar-widget");
  const pages = registry.contributions("sidebar-page");
  const suspendedWidgets = useSuspendedContributions("sidebar-widget");
  if (widgets.length === 0 && pages.length === 0 && suspendedWidgets.length === 0) return null;
  return <SidebarRegion {...props} widgets={widgets} pages={pages} suspendedWidgets={suspendedWidgets} />;
}

function SidebarRegion({ activeThread, draftProject, closeMobile, widgets, pages, suspendedWidgets }: SidebarRegionProps & {
  readonly widgets: readonly RegisteredContribution<"sidebar-widget">[];
  readonly pages: readonly RegisteredContribution<"sidebar-page">[];
  readonly suspendedWidgets: readonly SuspendedContributionNotice[];
}) {
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const { hiddenContributions } = useKiroshiActivationState();
  const activation = getKiroshiActivation();
  const visibleWidgets = widgets.filter((widget) => !hiddenContributions.includes(widget.qualifiedId));
  const hiddenWidgets = widgets.filter((widget) => hiddenContributions.includes(widget.qualifiedId));
  const group = useRef<HTMLDivElement>(null);
  const current = parsePageHref(href);
  const activeProject = useQuietThreadShell(activeThread) ?? draftProject;
  const threadEnvironmentId = activeThread?.environmentId;
  const threadId = activeThread?.threadId;
  const projectEnvironmentId = activeProject?.environmentId;
  const projectId = activeProject?.projectId;
  const scope = useMemo(() => createScope("sidebar-widget", {
    activeThread: threadEnvironmentId && threadId ? { environmentId: threadEnvironmentId, threadId } : null,
    activeProject: projectEnvironmentId && projectId ? { environmentId: projectEnvironmentId, projectId } : null,
  }), [threadEnvironmentId, threadId, projectEnvironmentId, projectId]);
  return (
    <SidebarGroup ref={group} className="max-h-48 shrink-0 overflow-auto" role="region" aria-label="Kiroshi extensions" data-kiroshi-sidebar="">
      {pages.length > 0 ? (
        <SidebarMenu>
          {pages.map((page) => {
            const active = current?.pluginId === page.pluginId && current.pageId === page.id;
            return (
              <SidebarMenuItem key={page.qualifiedId}>
                <SidebarMenuButton
                  isActive={active}
                  aria-current={active ? "page" : undefined}
                  data-kiroshi-page-entry={page.qualifiedId}
                  onClick={() => {
                    closeMobile();
                    void router.navigate({ href: pageHref(page.pluginId, page.id) });
                  }}
                >
                  {page.title}
                </SidebarMenuButton>
              </SidebarMenuItem>
            );
          })}
        </SidebarMenu>
      ) : null}
      {visibleWidgets.map((widget) => (
        <SidebarWidget
          key={widget.qualifiedId}
          contribution={widget}
          scope={scope}
          restoreFocus={() => focusStockSidebar(group.current ?? document.querySelector('[data-sidebar="sidebar"]'))}
          closeMobile={closeMobile}
          onHide={() => activation.hideContribution(widget.qualifiedId)}
        />
      ))}
      {suspendedWidgets.map((item) => (
        <section
          key={item.qualifiedId}
          aria-label={item.title}
          data-kiroshi-suspended={item.qualifiedId}
          data-kiroshi-unavailable={item.reason}
        >
          <div role="status" className="px-2 py-1 text-sm">
            {item.title} · {contributionMessage({ status: "unavailable", reason: item.reason })}
          </div>
        </section>
      ))}
      {hiddenWidgets.length > 0 ? (
        <div className="px-2 py-1 text-xs text-sidebar-muted-foreground" data-kiroshi-hidden-sidebar-widgets="">
          <span>{hiddenWidgets.length} hidden widget(s). </span>
          <button
            type="button"
            className="underline"
            onClick={() => {
              for (const widget of hiddenWidgets) activation.showContribution(widget.qualifiedId);
            }}
          >
            Show hidden widgets
          </button>
        </div>
      ) : null}
    </SidebarGroup>
  );
}

function KiroshiPageView({ page, contribution }: {
  readonly page: NonNullable<ReturnType<typeof parsePageHref>>;
  readonly contribution: RegisteredContribution<"sidebar-page">;
}) {
  const router = useRouter();
  const navigation = useContributionNavigation(page.pluginId);
  const hostBridge = useContributionHostBridge(page.pluginId);
  const scope = useMemo(() => createScope("sidebar-page", { location: page.location }), [page.location]);
  return (
    <MountedView<"sidebar-page">
      contribution={contribution}
      scope={scope}
      host={{
        ...navigation,
        ...hostBridge,
        reportError: () => {},
        navigate: (location, options) => {
          void router.navigate({ href: pageHref(page.pluginId, page.pageId, location), replace: options?.replace ?? false });
        },
      }}
      focusOnOpen
      restoreFocus={() => {
        const entry = document.querySelector<HTMLElement>(`[data-kiroshi-page-entry="${contribution.qualifiedId}"]`);
        if (entry) entry.focus();
      }}
    />
  );
}

function UnavailablePage({ reason, leave }: { readonly reason: UnavailableReason; readonly leave: () => void }) {
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Removing a focused page leaves focus on the body. If another control owns
    // focus, including stock thread search, let it keep the user's input.
    const button = back.current;
    if (button && button.ownerDocument.activeElement === button.ownerDocument.body) button.focus();
  }, []);
  return (
    <div className="space-y-2" data-kiroshi-unavailable={reason}>
      <h1 className="text-lg font-semibold">Extension page unavailable</h1>
      <p>{contributionMessage({ status: "unavailable", reason })}</p>
      <button type="button" className="min-h-6 underline" onClick={leave} ref={back}>
        Back to threads
      </button>
    </div>
  );
}

export function KiroshiSidebarPage() {
  const registry = useKiroshiRegistry();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const page = useMemo(() => parsePageHref(href), [href]);
  const contribution = page && registry.find("sidebar-page", page.pluginId, page.pageId);
  const suspendedReason = usePluginSuspensionReason(page?.pluginId ?? "");
  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden" data-kiroshi-page="">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {page && contribution ? (
          <>
            <h1 className="mb-2 text-lg font-semibold">{contribution.title}</h1>
            <KiroshiPageView key={contribution.qualifiedId} page={page} contribution={contribution} />
          </>
        ) : (
          <UnavailablePage reason={suspendedReason ?? "not-installed"} leave={() => void router.navigate({ to: "/" })} />
        )}
      </div>
    </SidebarInset>
  );
}
