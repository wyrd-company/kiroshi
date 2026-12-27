// What a caller of an API version before 1.2 reads. It is never shown an `everywhere` binding or
// which policy the Controller manages, and still sees where every plugin really runs.
import { acceptsVersion } from "./versions.ts";
import type { ControllerModel } from "./model.ts";
import type { AssignmentView, BindingId, LabeledTarget, PolicyList } from "./schema.generated.ts";

const isEverywhere = (id: BindingId): boolean => id.endsWith(":everywhere");

/** Every policy and binding, as the declared API version defines them. */
export function policyList(state: ControllerModel, apiVersion: string): PolicyList {
  const { revision, policies, bindings } = state;
  if (acceptsVersion(apiVersion, "1.2")) return { revision, policies, bindings };
  return { revision, policies: policies.map(({ name, plugins }) => ({ name, plugins })), bindings: bindings.filter(({ id }) => !isEverywhere(id)) };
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
        const known = placement.bindings.filter((id) => !isEverywhere(id));
        return { ...placement, bindings: known.length > 0 ? known : placement.bindings.map((id) => direct(id, target)) };
      }),
    })),
  };
}
