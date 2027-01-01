import { pageFailed } from "./page-health.ts";
import { useViewParts } from "../host/view-parts.tsx";
import { useWebLinks } from "../host/web-links.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  type ThreadRef,
  type UnavailableReason,
} from "../frontend-extensions/index.ts";
import { pluginSettingsHref } from "../host/activation.ts";
import {
  useContributionHostBridge,
  useContributionVisibility,
  CONTROLLER_PAUSED,
  usePluginSuspension,
} from "../host/activation-react.ts";
import { useKiroshiRegistry } from "../host/registry.ts";
import { SidebarInset } from "../../components/ui/sidebar";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { isElectron } from "../../env";
import { readThreadShell } from "../../state/entities";

const failureText = {
  "mount-failed": "Could not open the contribution.",
  "mount-timeout": "The contribution took too long to open.",
  "update-failed": "Could not update the contribution.",
  "invalid-field-value": "The field returned an invalid value.",
  reported: "The contribution reported a problem.",
};

export function contributionMessage(state: ContributionState, detail?: string): string | null {
  if (state.status === "failed") return state.message ?? failureText[state.code];
  if (state.status === "mounting") return "Loading…";
  if (state.status !== "unavailable") return null;
  return {
    "not-installed": "This contribution is not installed.",
    "plugin-disabled": "This plugin is disabled.",
    "signed-out": "Sign in to Kiroshi to use this contribution.",
    "grant-revoked": "This contribution’s access was revoked.",
    "server-unreachable": detail === "controller_unreachable" ? CONTROLLER_PAUSED : "The server for this contribution is unavailable.",
  }[state.reason];
}

function useContributionNavigation(pluginId: string) {
  const router = useRouter();
  const registry = useKiroshiRegistry();
  const openThread = (thread: ThreadRef) => {
    const ref = scopeThreadRef(EnvironmentId.make(thread.environmentId), ThreadId.make(thread.threadId));
    if (!readThreadShell(ref)) return;
    void router.navigate({ to: "/$environmentId/$threadId", params: ref });
  };
  const openPage: HostByPoint["sidebar-page"]["openPage"] = (pageId, location) => {
    if (!registry.find("sidebar-page", pluginId, pageId)) return;
    void router.navigate({ href: pageHref(pluginId, pageId, location) });
  };
  const openSettings: NonNullable<HostByPoint["sidebar-page"]["openSettings"]> = () => {
    void router.navigate({ href: pluginSettingsHref(pluginId) });
  };
  return { openThread, openPage, openSettings };
}

function MountedView({ contribution, scope, host, focusOnOpen, restoreFocus }: {
  readonly contribution: RegisteredContribution<"sidebar-page">;
  readonly scope: ScopeByPoint["sidebar-page"];
  readonly host: HostByPoint["sidebar-page"];
  readonly focusOnOpen?: boolean;
  readonly restoreFocus: () => void;
}) {
  const links = useWebLinks();
  const { createParts, overlay } = useViewParts(links);
  const container = useRef<HTMLDivElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const instance = useRef<HostedView<"sidebar-page"> | null>(null);
  const [state, setState] = useState<ContributionState>({ status: "mounting" });
  const suspension = usePluginSuspension(contribution.pluginId);
  const suspendedReason = suspension?.reason ?? null;
  const shouldFocus = useRef(focusOnOpen === true);
  const focusNotice = useRef(false);
  const latest = useRef({ scope, host, restoreFocus, suspendedReason });
  useLayoutEffect(() => {
    latest.current = { scope, host, restoreFocus, suspendedReason };
  });
  useLayoutEffect(() => {
    if (!container.current) return;
    let disposing = false;
    const owner = hostView<"sidebar-page">(contribution, {
      createParts,
      element: container.current,
      scope: latest.current.scope,
      // A mounted plugin can call the current navigation handlers after a router or registry update.
      host: new Proxy(latest.current.host, {
        get(_target, key) {
          return key === "openLink" ? links.open : Reflect.get(latest.current.host, key);
        },
      }),
      onStateChange: (next) => {
        if (disposing) return;
        if (contribution.observeDot && (next.status === "failed" || next.status === "mounted")) {
          pageFailed(contribution).setState(next.status === "failed");
        }
        setState(next);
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
      else if (notice.current) notice.current.focus();
      else latest.current.restoreFocus();
    }
    focusNotice.current = false;
    shouldFocus.current = false;
  }, [state]);

  const message = contributionMessage(state, suspension?.detail);
  return (
    <div data-kiroshi-contribution={contribution.qualifiedId}>
      <div ref={container} />
      {overlay}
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

function KiroshiPageView({ page, contribution }: {
  readonly page: NonNullable<ReturnType<typeof parsePageHref>>;
  readonly contribution: RegisteredContribution<"sidebar-page">;
}) {
  const router = useRouter();
  const navigation = useContributionNavigation(page.pluginId);
  const hostBridge = useContributionHostBridge(page.pluginId);
  const scope = useMemo(() => createScope("sidebar-page", { location: page.location }), [page.location]);
  return (
    <MountedView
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
        (entry ?? document.querySelector<HTMLElement>("[data-kiroshi-page-menu]"))?.focus();
      }}
    />
  );
}

function UnavailablePage({ reason, detail, leave }: { readonly detail: string | undefined; readonly reason: UnavailableReason | "hidden"; readonly leave: () => void }) {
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
      <p>{reason === "hidden" ? "This page is turned off in Settings → Plugins." : contributionMessage({ status: "unavailable", reason }, detail)}</p>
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
  const visible = useContributionVisibility();
  const suspension = usePluginSuspension(page?.pluginId ?? "");
  return (
    <SidebarInset role="main" className="h-dvh min-h-0 overflow-hidden" data-kiroshi-page="">
      {/* Keeps the place of the button that opens the sidebar free, as the stock pages do. */}
      <WorkspacePageHeader electron={isElectron} />
      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
        {page && contribution && visible(contribution) ? (
          <>
            <h1 className="mb-2 text-lg font-semibold">{contribution.title}</h1>
            <KiroshiPageView key={contribution.qualifiedId} page={page} contribution={contribution} />
          </>
        ) : (
          <UnavailablePage detail={suspension?.detail} reason={contribution ? "hidden" : suspension?.reason ?? "not-installed"} leave={() => void router.navigate({ to: "/" })} />
        )}
      </div>
    </SidebarInset>
  );
}
