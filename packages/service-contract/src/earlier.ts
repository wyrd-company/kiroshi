// What a caller of an earlier API version reads, and what it can send. Before 1.2 it is never shown
// an `everywhere` binding or which policy the Controller manages, and still sees where every plugin
// really runs. Before 1.3 it lists and adds the plugins of npm alone, and reads no reason of 1.3.
// Before 1.4 it does not learn how the calls of a connection are signed and limited.
// Before 1.6 only the staged reply carries access, split into required and optional lists.
import { isEverywhereBinding } from "./assignment.ts";
import { acceptsVersion } from "./versions.ts";
import type { ControllerModel } from "./model.ts";
import type { ApiError, AssignmentView, EarlierPublishedPlugin, EarlierStagedPlugin, EarlierStagedUpdate, PublishedPlugin, StagedUpdate, BindingId, LabeledTarget, PluginAddRequest, PluginCatalog, PluginConnection, PluginStageRequest, PluginUpdateStageRequest, PolicyList, StagedPlugin } from "./schema.generated.ts";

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

export interface EarlierPluginCatalog {
  readonly sources: PluginCatalog["sources"];
  readonly plugins: readonly EarlierPublishedPlugin[];
}

function earlierPlugin({ uses: _uses, icon: _icon, connections: _connections, ...plugin }: PublishedPlugin): EarlierPublishedPlugin {
  return plugin;
}

/** The published plugins as the declared API version defines them. */
export function catalogIn(catalog: PluginCatalog, apiVersion: string): PluginCatalog | EarlierPluginCatalog {
  if (acceptsVersion(apiVersion, "1.6")) return catalog;
  const visible = ({ source }: { source: string }) => acceptsVersion(apiVersion, "1.3") || source === "npm";
  return { sources: catalog.sources.filter(visible), plugins: catalog.plugins.filter(visible).map(earlierPlugin) };
}

/** Earlier callers see all uses as required and no suggestions or requests for approval. */
export function stagedPluginIn(staged: StagedPlugin, apiVersion: string): StagedPlugin | EarlierStagedPlugin {
  if (acceptsVersion(apiVersion, "1.6")) return staged;
  return { ...staged, plugin: earlierPlugin(staged.plugin), access: { required: staged.plugin.uses, optional: [] }, ...(acceptsVersion(apiVersion, "1.3") && { suggestedRequired: [] }) };
}

export function stagedUpdateIn(staged: StagedUpdate, installed: readonly string[], apiVersion: string): StagedUpdate | EarlierStagedUpdate {
  if (acceptsVersion(apiVersion, "1.6")) return staged;
  const { uses } = staged.plugin;
  const access = { required: uses.filter((name) => !installed.includes(name)), optional: [], removed: installed.filter((name) => !uses.includes(name)) };
  return { ...staged, plugin: earlierPlugin(staged.plugin), access, peopleToAsk: 0 };
}

/** A plugin's connection as the declared API version defines it. */
export function pluginConnectionIn(connection: PluginConnection, apiVersion: string): PluginConnection {
  if (acceptsVersion(apiVersion, "1.4")) return connection;
  const { signed: _signed, personOnly: _personOnly, controllerOnly: _controllerOnly, ...earlier } = connection;
  return earlier;
}

/** What stands in for a reason of API 1.3 that answers a request from before it. The others answer only requests that 1.3 adds. */
const FALLBACKS: Readonly<Record<string, string>> = {
  connection_exists: "policy_in_use",
  secret_refused: "policy_in_use",
  secret_changed: "policy_in_use",
  secret_unreadable: "policy_in_use",
  secrets_unreachable: "server_unavailable",
};

/** An error as the declared API version defines it: with the same code and message, and a reason it knows. */
export function errorIn(error: ApiError, apiVersion: string): ApiError {
  const reason = "reason" in error && error.reason !== undefined ? FALLBACKS[error.reason] : undefined;
  return reason === undefined || acceptsVersion(apiVersion, "1.3") ? error : ({ ...error, reason } as ApiError);
}

/** Whether an API version defines a request to stage or to add a plugin with everything it names. */
export function definesPluginRequest(apiVersion: string, request: PluginStageRequest | PluginUpdateStageRequest | PluginAddRequest): boolean {
  if (acceptsVersion(apiVersion, "1.3")) return true;
  if ("stagedId" in request) return request.use !== "required";
  return "source" in request && request.source === "npm";
}
