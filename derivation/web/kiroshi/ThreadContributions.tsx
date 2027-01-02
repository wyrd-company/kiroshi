import { useViewParts } from "./view-parts.tsx";
import { useWebLinks } from "./web-links.ts";
import { useRouter } from "@tanstack/react-router";
import { createPortal } from "react-dom";
import {
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  type RefCallback,
  type ReactNode,
  type Ref,
  useState,
} from "react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  createRightPanelTabScope,
  createThreadDetailsWidgetScope,
  hostView,
  pageHref,
  threadKey,
  type ContributionState,
  type HostedView,
  type HostByPoint,
  type InlinePoint,
  type RegisteredContribution,
  type ScopeByPoint,
  type ThreadScope,
  type UnavailableReason,
} from "../frontend-extensions/index.ts";
import { pluginSettingsHref } from "./activation.ts";
import {
  useVisibleContributions,
  useContributionHostBridge,
  useContributionVisibility,
  CONTROLLER_PAUSED,
  usePluginSuspension,
} from "./activation-react.ts";
import { observeResize } from "../../lib/observeResize";
import { useFailureReport } from "./contribution-failures.ts";
import type { PluginSettingsHostCalls } from "./plugin-settings.ts";
import { useKiroshiRegistry } from "./registry";
import { requestPanelFocus, type PanelFocusRequest } from "./panel-focus";
import { Button } from "../../components/ui/button";
import { Empty, EmptyDescription } from "../../components/ui/empty";
import { cn } from "../../lib/utils";
import {
  useRightPanelStore,
  type RightPanelSurface,
} from "../../rightPanelStore";

type Point = InlinePoint | "thread-hover-widget" | "thread-details-widget" | "right-panel-tab" | "settings-section" | "composer-button" | "message-check";

const UNAVAILABLE_TEXT: Readonly<Record<UnavailableReason, string>> = {
  "not-installed": "is no longer installed.",
  "plugin-disabled": "is disabled.",
  "signed-out": "requires signing in to Kiroshi.",
  "grant-revoked": "no longer has required access.",
  "server-unreachable": "cannot reach its server right now.",
};

export function unavailableText(title: string, reason: UnavailableReason, detail?: string) {
  if (reason === "server-unreachable" && detail === "controller_unreachable") return CONTROLLER_PAUSED;
  return `${title} ${UNAVAILABLE_TEXT[reason]}`;
}

function ViewNotice({ panel, ref, reason, children, action }: {
  panel: boolean;
  ref?: Ref<HTMLDivElement>;
  reason?: UnavailableReason | "hidden";
  children: ReactNode;
  action?: ReactNode;
}) {
  const status = { ref, role: "status", tabIndex: -1, "data-kiroshi-unavailable": reason };
  return panel ? (
    <Empty {...status} size="compact" className="min-h-full justify-center-safe">
      <EmptyDescription>{children}</EmptyDescription>
      {action}
    </Empty>
  ) : (
    <div {...status} className="flex flex-wrap items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
      <span>{children}</span>
      {action}
    </div>
  );
}

export function viewNavigation(
  router: ReturnType<typeof useRouter>,
  pluginId: string,
): Pick<HostByPoint[Point], "openThread" | "openPage" | "openSettings"> {
  return {
    openThread: (thread) => {
      router.history.push(
        `/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`,
      );
    },
    openPage: (pageId, location) => {
      router.history.push(pageHref(pluginId, pageId, location));
    },
    openSettings: () => {
      router.history.push(pluginSettingsHref(pluginId));
    },
  };
}

export function ContributionView<P extends Point>({
  contribution,
  scope,
  focusRequest,
  onClose,
  onFocusLeave,
  onStateChange,
  settingsCalls,
  checkCalls,
  commentCalls,
  quiet = false,
}: {
  contribution: RegisteredContribution<P>;
  scope: ScopeByPoint[P];
  focusRequest?: Pick<PanelFocusRequest, "take" | "cancel"> | undefined;
  onClose?: (() => void) | undefined;
  onFocusLeave?: ((element: HTMLElement) => void) | undefined;
  onStateChange?: ((state: ContributionState) => void) | undefined;
  /** The settings writes only a settings section can make. */
  settingsCalls?: PluginSettingsHostCalls | undefined;
  /** What only a message check can do with its choices and the kept message. */
  checkCalls?: Pick<HostByPoint["message-check"], "show" | "modelName" | "send"> | undefined;
  commentCalls?: Pick<HostByPoint["cite-button"], "insertComposerText" | "readComposerText">;
  /** Leaves a failure to the plugin's page in Settings, for what shows without the person opening it. */
  quiet?: boolean;
}) {
  const view = useRef<HostedView<P> | null>(null);
  const links = useWebLinks("thread" in scope ? scope.thread : undefined);
  const { createParts, overlay } = useViewParts(links, contribution.point);
  const container = useRef<HTMLDivElement>(null);
  const notice = useRef<HTMLDivElement>(null);
  const pendingFailureFocus = useRef<ContributionState | null>(null);
  const [state, setState] = useState<ContributionState>({ status: "mounting" });
  const navigation = viewNavigation(useRouter(), contribution.pluginId);
  const hostBridge = useContributionHostBridge(contribution.pluginId);
  const suspension = usePluginSuspension(contribution.pluginId);
  const suspendedReason = suspension?.reason ?? null;
  const mount = useEffectEvent((element: HTMLDivElement) => {
    let disposed = false;
    let latestState: ContributionState | undefined;
    const hosted = hostView<P>(contribution, {
      createParts,
      element,
      scope,
      host: {
        ...navigation,
        ...hostBridge,
        openLink: links.open,
        reportError() {},
        ...(onClose === undefined ? {} : { close: onClose }),
        ...settingsCalls,
        ...commentCalls,
        // Kiroshi gives a plugin that checks messages no call for what they say.
        ...(checkCalls ? { ...checkCalls, readComposerText: undefined, insertComposerText: undefined } : {}),
      } as unknown as HostByPoint[P],
      onStateChange: (next) => {
        latestState = next;
        pendingFailureFocus.current = null;
        if (!disposed) {
          setState(next);
          onStateChange?.(next);
        }
      },
      onFocusLeave: () => {
        if (!quiet && (latestState?.status === "failed" || latestState?.status === "unavailable")) {
          // The notice belongs to React and may not exist until the next commit.
          pendingFailureFocus.current = latestState;
          const doc = element.ownerDocument;
          if (doc.activeElement === doc.body) {
            // Keep the stock details popover from restoring focus to its frame.
            element.focus();
          }
          return;
        }
        queueMicrotask(() => {
          const doc = element.ownerDocument;
          if (doc.activeElement === doc.body) onFocusLeave?.(element);
        });
      },
    });
    if (suspendedReason !== null) hosted.suspend(suspendedReason);
    view.current = hosted;
    return () => {
      disposed = true;
      hosted.dispose();
      view.current = null;
    };
  });

  useLayoutEffect(() => {
    if (container.current) return mount(container.current);
  }, [contribution]);

  useLayoutEffect(() => {
    const hosted = view.current;
    if (!hosted) return;
    if (suspendedReason !== null) {
      if (hosted.state.status !== "unavailable" || hosted.state.reason !== suspendedReason) {
        hosted.suspend(suspendedReason);
      }
    } else if (hosted.state.status === "unavailable") {
      hosted.resume();
    }
  }, [suspendedReason]);

  useLayoutEffect(() => {
    if (view.current?.scope !== scope) view.current?.update(scope);
  }, [scope]);

  useLayoutEffect(() => {
    if (pendingFailureFocus.current !== state) return;
    pendingFailureFocus.current = null;
    const element = container.current;
    if (!element) return;
    const doc = element.ownerDocument;
    if (
      doc.activeElement === doc.body ||
      element.contains(doc.activeElement)
    ) {
      notice.current?.focus();
    }
  }, [state]);

  useLayoutEffect(() => {
    return () => focusRequest?.cancel();
  }, [contribution, focusRequest]);

  useLayoutEffect(() => {
    if (!focusRequest) return;
    const hosted = view.current;
    if (hosted?.state.status === "mounted" && focusRequest.take()) {
      hosted.focus();
    } else if (
      (hosted?.state.status === "failed" || hosted?.state.status === "unavailable") &&
      notice.current &&
      focusRequest.take()
    ) {
      notice.current.focus();
    }
  }, [contribution, focusRequest, state.status]);

  const failure = state.status === "failed" ? state : null;
  const unavailable = state.status === "unavailable" ? state : null;
  const failureText = failure && (failure.message || (failure.code === "mount-timeout" ? "It took too long to load." : "The plugin stopped working."));
  useFailureReport(contribution, quiet ? failureText : null, () => view.current?.retry());
  return (
    <>
      <div ref={container} tabIndex={-1} />
      {overlay}
      {state.status === "mounting" && (!quiet || contribution.point === "message-check") ? (
        <ViewNotice panel={contribution.point === "right-panel-tab"}>Loading {contribution.title}…</ViewNotice>
      ) : null}
      {unavailable && !quiet ? (
        <ViewNotice panel={contribution.point === "right-panel-tab"} ref={notice} reason={unavailable.reason}>
          {unavailableText(contribution.title, unavailable.reason, suspension?.detail)}
        </ViewNotice>
      ) : null}
      {failure && !quiet ? (
        <ViewNotice panel={contribution.point === "right-panel-tab"} ref={notice} action={
          <Button
            size="sm"
            variant="outline"
            onClick={(event) => {
              const button = event.currentTarget;
              if (button.ownerDocument.activeElement === button) {
                container.current?.focus();
              }
              view.current?.retry();
            }}
          >
            Retry
          </Button>
        }>
          {!failure.message && failure.code !== "mount-timeout" ? `${contribution.title} stopped working.` : `${contribution.title}. ${failureText}`}
        </ViewNotice>
      ) : null}
    </>
  );
}

export function KiroshiDetailsWidgets({
  thread,
  projectId,
  isServerThread,
}: {
  thread: ScopedThreadRef;
  projectId: string | null;
  isServerThread: boolean;
}) {
  const widgets = useVisibleContributions("thread-details-widget");
  const { environmentId, threadId } = thread;
  const scope = useMemo(
    () =>
      createThreadDetailsWidgetScope({
        thread: { environmentId, threadId },
        project: projectId === null ? null : { environmentId, projectId },
        isServerThread,
      }),
    [environmentId, threadId, projectId, isServerThread],
  );

  if (widgets.length === 0) return null;
  return (
    <div data-kiroshi-details-widgets>
      {widgets.map((widget) => (
        <DetailsWidget key={widget.qualifiedId} widget={widget} scope={scope} />
      ))}
    </div>
  );
}

function DetailsWidget({ widget, scope }: { widget: RegisteredContribution<"thread-details-widget">; scope: ScopeByPoint["thread-details-widget"] }) {
  // A plugin can render into a shadow root, or add and remove content after mount.
  // Keep its width stable while empty and measure only what it and the host notices draw.
  const content = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => observeResize(content.current!, ([entry]) => {
    setVisible(entry!.contentRect.height > 0);
  }), []);
  return (
    <div
      className={cn("px-2", visible && "border-t border-border/65 pt-2 pb-2.5")}
      data-kiroshi-details-widget={widget.qualifiedId}
    >
      <div
        ref={content}
        className={cn(
          "mx-px flow-root px-2.5",
          // A top-level stock row already has the same padding and a transparent 1px border.
          "[&_[data-kiroshi-contribution]>[data-kiroshi-row]]:mx-[calc(-1px---spacing(2.5))]",
          "[&_[data-kiroshi-contribution]>[data-kiroshi-row]]:w-[calc(100%+2px+--spacing(5))]",
        )}
      >
        <ContributionView<"thread-details-widget">
          quiet
          contribution={widget}
          scope={scope}
          onFocusLeave={(element) =>
            element.ownerDocument
              .querySelector<HTMLElement>(
                "[data-thread-details-panel] button:not([disabled])",
              )
              ?.focus()
          }
        />
      </div>
    </div>
  );
}

function KiroshiPanelView({
  threadScope,
  surface,
  visible,
  focusRequest,
  onClose,
}: {
  threadScope: ThreadScope;
  surface: import("./panel-storage").KiroshiPanelSurface;
  visible: boolean;
  focusRequest: PanelFocusRequest | undefined;
  onClose: () => void;
}) {
  const contribution = useKiroshiRegistry().find(
    "right-panel-tab",
    surface.pluginId,
    surface.contributionId,
  );
  const isVisible = useContributionVisibility();
  const hidden = contribution && !isVisible(contribution);
  const suspension = usePluginSuspension(surface.pluginId);
  const missingReason = suspension?.reason ?? "not-installed";
  const scope = useMemo(
    () => createRightPanelTabScope({ ...threadScope, visible }),
    [threadScope, visible],
  );
  const unavailable = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if ((!contribution || hidden) && visible && focusRequest?.take())
      unavailable.current?.focus();
  }, [contribution, hidden, focusRequest, visible]);

  return (
    <div
      className="min-h-0 flex-1 overflow-auto p-1.5"
      data-kiroshi-panel-view={surface.id}
      hidden={!visible}
      inert={!visible}
    >
      {contribution && !hidden ? (
        <ContributionView<"right-panel-tab">
          key={threadKey(scope.thread)}
          contribution={contribution}
          scope={scope}
          focusRequest={focusRequest}
          onClose={onClose}
          onFocusLeave={(element) => {
            if (
              unavailable.current?.isConnected &&
              !unavailable.current.parentElement?.hidden
            ) {
              unavailable.current.focus();
              return;
            }
            const strip = element.ownerDocument.querySelector(
              "[data-right-panel-tab-list]",
            );
            const fallback =
              strip?.querySelector<HTMLElement>(
                "[data-active-tab='true'] button[aria-pressed]",
              ) ??
              strip?.querySelector<HTMLElement>(
                "button[aria-label='Add panel surface']",
              );
            fallback?.focus();
          }}
        />
      ) : (
        <ViewNotice
          panel
          ref={unavailable}
          reason={hidden ? "hidden" : missingReason}
          action={<Button size="sm" variant="outline" onClick={onClose}>Close tab</Button>}
        >
          {hidden ? `${surface.title} is turned off in Settings → Plugins.` : unavailableText(surface.title, missingReason, suspension?.detail)}
        </ViewNotice>
      )}
    </div>
  );
}

export function KiroshiPanelSlot({
  attach,
}: {
  attach: RefCallback<HTMLDivElement>;
}) {
  return <div className="flex min-h-0 flex-1 flex-col" ref={attach} />;
}

/** Keep each open tab mounted even while the stock panel shell is hidden or changing layout. */
export function useKiroshiPanelViews(
  doc: Document,
  thread: ScopedThreadRef | null,
  projectId: string | null,
  isServerThread: boolean,
  surfaces: readonly RightPanelSurface[],
  activeSurfaceId: string | null,
) {
  const tabs = surfaces.filter((surface) => surface.kind === "kiroshi");
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  const [focus, setFocus] = useState<PanelFocusRequest | null>(null);
  const environmentId = thread?.environmentId;
  const threadId = thread?.threadId;
  const scope = useMemo(
    () =>
      environmentId === undefined || threadId === undefined
        ? null
        : createThreadDetailsWidgetScope({
            thread: { environmentId, threadId },
            project: projectId === null ? null : { environmentId, projectId },
            isServerThread,
          }),
    [environmentId, threadId, projectId, isServerThread],
  );
  const key = scope === null ? null : threadKey(scope.thread);
  const hasTabs = tabs.length > 0;

  useLayoutEffect(() => {
    if (focus && (focus.thread !== key || focus.surface !== activeSurfaceId)) {
      focus.cancel();
    }
  }, [focus, key, activeSurfaceId]);

  useLayoutEffect(() => {
    if (!hasTabs) {
      // A later visit must wait for its new container instead of mounting into the detached one.
      setPortal(null);
      return;
    }
    const node = doc.createElement("div");
    node.className = "flex min-h-0 flex-1 flex-col";
    setPortal(node);
    return () => node.remove();
  }, [doc, hasTabs]);

  return {
    attach: useCallback(
      (element: HTMLDivElement | null) => {
        if (!element || !portal) return;
        element.append(portal);
        return () => {
          const owner = portal.ownerDocument;
          const hadFocus = portal.contains(owner.activeElement);
          portal.remove();
          if (hadFocus)
            queueMicrotask(() => {
              if (owner.activeElement !== owner.body) return;
              const activeTab = owner.querySelector<HTMLElement>(
                '[data-right-panel-tab-list] [data-active-tab="true"] button[aria-pressed]',
              );
              (
                activeTab ??
                owner.querySelector<HTMLElement>("[data-right-panel-toggle]")
              )?.focus();
            });
        };
      },
      [portal],
    ),
    focus(surface: RightPanelSurface) {
      if (key !== null && surface.kind === "kiroshi")
        setFocus(requestPanelFocus(doc, key, surface.id));
    },
    views:
      hasTabs && portal && scope && thread
        ? createPortal(
            tabs.map((surface) => {
              const visible = activeSurfaceId === surface.id;
              return (
                <KiroshiPanelView
                  key={`${key}:${surface.id}`}
                  threadScope={scope}
                  surface={surface}
                  visible={visible}
                  focusRequest={
                    visible &&
                    focus?.thread === key &&
                    focus?.surface === surface.id
                      ? focus
                      : undefined
                  }
                  onClose={() =>
                    useRightPanelStore
                      .getState()
                      .closeSurface(thread, surface.id)
                  }
                />
              );
            }),
            portal,
          )
        : null,
  };
}
