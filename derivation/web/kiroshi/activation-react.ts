import { useMemo, useSyncExternalStore } from "react";
import type { ActiveTarget, ExtensionPointId, InsertComposerTextOptions, InsertComposerTextResult, OperationCallOptions, OperationCallResult, SettingsSnapshot, UnavailableReason } from "../frontend-extensions/index.ts";
import { useComposerHandleContext } from "../../composerHandleContext";
import {
  getKiroshiActivation,
  type LiveActivationState,
  type SuspendedContributionNotice,
  type SuspendedPluginDescriptor,
} from "./activation.ts";
import { insertComposerText } from "./composer.ts";

export function useKiroshiActivationState(): LiveActivationState {
  const controller = getKiroshiActivation();
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}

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

export function useIsContributionHidden(qualifiedId: string): boolean {
  const state = useKiroshiActivationState();
  return state.hiddenContributions.includes(qualifiedId);
}

export function useContributionHostBridge(pluginId: string) {
  // The composer of the window and thread view this contribution is drawn in.
  const composerRef = useComposerHandleContext();
  return useMemo(() => {
    const controller = getKiroshiActivation();
    return {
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
      insertComposerText(text: string, options?: InsertComposerTextOptions): InsertComposerTextResult {
        return insertComposerText(composerRef?.current, text, options);
      },
    };
  }, [pluginId, composerRef]);
}
