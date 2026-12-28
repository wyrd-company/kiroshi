// What a caller of an earlier API version reads, and what it can send. Before 1.2 it is never shown
// an `everywhere` binding or which policy the Controller manages, and still sees where every plugin
// really runs. Before 1.3 it lists and adds the plugins of npm alone.
import { isEverywhereBinding } from "./assignment.ts";
import { acceptsVersion } from "./versions.ts";
import type { ControllerModel } from "./model.ts";
import type { AssignmentView, BindingId, LabeledTarget, PluginAddRequest, PluginCatalog, PluginStageRequest, PluginUpdateStageRequest, PolicyList, StagedPlugin } from "./schema.generated.ts";

/** Every policy and binding, as the declared API version defines them. */
export function policyList(state: ControllerModel, apiVersion: string): PolicyList {
  const { revision, policies, bindings } = state;
  if (acceptsVersion(apiVersion, "1.2")) return { revision, policies, bindings };
  return { revision, policies: policies.map(({ name, plugins }) => ({ name, plugins })), bindings: bindings.filter(({ id }) => !isEverywhereBinding(id)) };
}

/** An `everywhere` binding on one target, as the binding of its policy to that target that an earlier version knows. */
function direct(id: BindingId, target: LabeledTarget): BindingId {
  const policy = id.slice(0, id.indexOf(":"));
  return target.kind === "controller" ? `${policy}:controller` : `${policy}:agent:${target.agentId}`;
}

/**
 * An assignment as the declared API version defines it. Where only `everywhere` bindings place a
 * plugin, an earlier version reads the binding of the same policy to that target in their place.
 */
export function assignmentIn(view: AssignmentView, apiVersion: string): AssignmentView {
  if (acceptsVersion(apiVersion, "1.2")) return view;
  return {
    revision: view.revision,
    targets: view.targets.map(({ target, plugins }) => ({
      target,
      plugins: plugins.map((placement) => {
        const known = placement.bindings.filter((id) => !isEverywhereBinding(id));
        return { ...placement, bindings: known.length > 0 ? known : placement.bindings.map((id) => direct(id, target)) };
      }),
    })),
  };
}

/** The published plugins as the declared API version defines them. */
export function catalogIn(catalog: PluginCatalog, apiVersion: string): PluginCatalog {
  if (acceptsVersion(apiVersion, "1.3")) return catalog;
  return { sources: catalog.sources.filter(({ source }) => source === "npm"), plugins: catalog.plugins.filter(({ source }) => source === "npm") };
}

/** A staged package as the declared API version defines it. */
export function stagedPluginIn({ suggestedRequired, ...staged }: StagedPlugin, apiVersion: string): StagedPlugin {
  return acceptsVersion(apiVersion, "1.3") && suggestedRequired !== undefined ? { ...staged, suggestedRequired } : staged;
}

/** Whether an API version defines a request to stage or to add a plugin with everything it names. */
export function definesPluginRequest(apiVersion: string, request: PluginStageRequest | PluginUpdateStageRequest | PluginAddRequest): boolean {
  if (acceptsVersion(apiVersion, "1.3")) return true;
  if ("stagedId" in request) return request.use !== "required";
  return "source" in request && request.source === "npm";
}
