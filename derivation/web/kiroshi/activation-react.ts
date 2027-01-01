import { useRouter } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useSyncExternalStore } from "react";
import type {
  ActiveTarget,
  DataOf,
  ExtensionPointId,
  HostNotification,
  InsertComposerTextOptions,
  InsertComposerTextResult,
  OpenFileOptions,
  OpenPanelTabOptions,
  OperationCallOptions,
  OperationCallResult,
  ProjectRef,
  ReadComposerTextOptions,
  ReadComposerTextResult,
  SettingsSnapshot,
  StartThreadOptions,
  StartThreadResult,
  ThreadRef,
  UnavailableReason,
} from "../frontend-extensions/index.ts";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useComposerHandleContext } from "../../composerHandleContext";
import { createNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useRightPanelStore } from "../../rightPanelStore";
import { readProjects } from "../../state/entities";
import {
  getKiroshiActivation,
  type LiveActivationState,
  type SuspendedContributionNotice,
  type SuspendedPluginDescriptor,
} from "./activation.ts";
import { fileLocation, notificationContent, startThread } from "./app-actions.ts";
import { insertComposerText, readComposerText } from "./composer.ts";
import { kiroshiPanelSurface } from "./panel-storage.ts";
import { getKiroshiRegistry, useKiroshiRegistry } from "./registry.ts";

export function useKiroshiActivationState(): LiveActivationState {
  const controller = getKiroshiActivation();
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}

export const CONTROLLER_PAUSED = "Waiting for the Kiroshi Controller to reconnect.";

export function usePluginSuspension(pluginId: string): SuspendedPluginDescriptor | null {
  const state = useKiroshiActivationState();
  return state.suspendedByPlugin[pluginId] ?? null;
}

export function usePluginSuspensionReason(pluginId: string): UnavailableReason | null {
  return usePluginSuspension(pluginId)?.reason ?? null;
}

export function useSuspendedContributions(point: ExtensionPointId): readonly SuspendedContributionNotice[] {
  const { suspendedContributions } = useKiroshiActivationState();
  return useMemo(
    () => suspendedContributions.filter((item) => item.point === point),
    [suspendedContributions, point],
  );
}

type Place = { readonly qualifiedId: string; readonly startsHidden?: boolean };

export function useContributionVisibility() {
  const { hiddenContributions, shownContributions } = useKiroshiActivationState();
  return useMemo(() => ({ qualifiedId, startsHidden }: Place) =>
    !hiddenContributions.includes(qualifiedId) && (!startsHidden || shownContributions.includes(qualifiedId)),
  [hiddenContributions, shownContributions]);
}

export function useVisibleContributions<P extends ExtensionPointId>(point: P) {
  const registered = useKiroshiRegistry().contributions(point);
  const visible = useContributionVisibility();
  return useMemo(() => registered.filter(visible), [registered, visible]);
}

export function setContributionVisible({ qualifiedId }: Place, visible: boolean) {
  const controller = getKiroshiActivation();
  if (visible) controller.showContribution(qualifiedId);
  else controller.hideContribution(qualifiedId);
}

export const stockThreadRef = (thread: ThreadRef) =>
  scopeThreadRef(EnvironmentId.make(thread.environmentId), ThreadId.make(thread.threadId));

const stockProjectRef = (project: ProjectRef) =>
  scopeProjectRef(EnvironmentId.make(project.environmentId), ProjectId.make(project.projectId));

/** `closeSidebar` closes the sidebar where it covers the view a call opens. */
export function useContributionHostBridge(pluginId: string, closeSidebar?: () => void) {
  const host = useContributionHostFactory(closeSidebar);
  return useMemo(() => host(pluginId), [host, pluginId]);
}

/** A menu can ask several plugins for entries at once. Each gets only its own bridge. */
export function useContributionHostFactory(closeSidebar?: () => void) {
  const router = useRouter();
  // The composer of the window and thread view this contribution is drawn in.
  const composerRef = useComposerHandleContext();
  return useMemo(() => {
    const controller = getKiroshiActivation();
    return (pluginId: string) => ({
      callOperation<Result = unknown>(operation: string, options: OperationCallOptions): Promise<OperationCallResult<Result>> {
        return controller.callOperation<Result>(pluginId, operation, options);
      },
      activeTargets(): readonly ActiveTarget[] {
        return controller.activeTargets(pluginId);
      },
      onActiveTargetsChange(listener: (targets: readonly ActiveTarget[]) => void): () => void {
        return controller.onActiveTargetsChange(pluginId, listener);
      },
      getSettings(): SettingsSnapshot | null {
        return controller.pluginSettings(pluginId);
      },
      onSettingsChange(listener: (settings: SettingsSnapshot | null) => void): () => void {
        return controller.onPluginSettingsChange(pluginId, listener);
      },
      onDataChange(of: DataOf, listener: () => void): () => void {
        return controller.onDataChange(pluginId, of, listener);
      },
      insertComposerText(text: string, options?: InsertComposerTextOptions): InsertComposerTextResult {
        return insertComposerText(composerRef?.current, text, options);
      },
      readComposerText(options?: ReadComposerTextOptions): ReadComposerTextResult {
        return readComposerText(composerRef?.current, options);
      },
      openPanelTab(tabId: string, { thread }: OpenPanelTabOptions): void {
        const tab = getKiroshiRegistry().find("right-panel-tab", pluginId, tabId);
        if (!tab) throw new Error(`${pluginId} has no right panel tab ${String(tabId)}.`);
        closeSidebar?.();
        useRightPanelStore.getState().openKiroshiTab(stockThreadRef(thread), kiroshiPanelSurface(pluginId, tab.id, tab.title));
      },
      openFile(path: string, options: OpenFileOptions): void {
        const file = fileLocation(path, options);
        closeSidebar?.();
        useRightPanelStore.getState().openFile(stockThreadRef(options.thread), file.path, file.line);
      },
      notify(notification: HostNotification): void {
        toastManager.add(stackedThreadToast(notificationContent(notification)));
      },
      startThread(project: ProjectRef, options?: StartThreadOptions): Promise<StartThreadResult> {
        return startThread({
          hasProject: ({ environmentId, projectId }) =>
            readProjects().some((item) => item.id === projectId && item.environmentId === environmentId && item.archivedAt == null),
          open: (target, prompt) => {
            closeSidebar?.();
            return createNewThreadHandler(router)(stockProjectRef(target), prompt === undefined ? {} : { prompt });
          },
          draftText: (draftId) => useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "",
        }, project, options);
      },
    });
  }, [composerRef, router, closeSidebar]);
}
