// Where a package comes from that no source lists, and a newer release still on disk.
import { ask, h } from "./dom.js";
import { applyChange } from "./placement.js";
import { ADD_PACKAGE, pluginAddress } from "./pieces.js";
import { listed, nameOf } from "./words.js";

export function packageActions({ request, installed, navigate, refresh }) {
  const input = (id, placeholder, type = "text") => h("input", { id, type, placeholder });
  /** Asks where the package is. The page that adds a listed plugin, or updates `plugin`, does the rest. */
  function open(plugin) {
    const folder = input("package-folder", "/srv/plugins/example");
    // Its author comes back here after each change.
    if (plugin?.source.kind === "local") folder.value = plugin.source.directory;
    const name = input("package-name", "@example/links");
    const version = input("package-version", "1.0.0");
    const registry = input("package-registry", "https://registry.npmjs.org", "url");
    const local = h("div", {}, h("label", { for: folder.id }, "Folder on the Controller"), folder);
    const remote = h("div", { class: "fields", hidden: true },
      h("div", {}, h("label", { for: name.id }, "Package name"), name),
      h("div", {}, h("label", { for: version.id }, "Version"), version),
      h("div", {}, h("label", { for: registry.id }, "Registry URL"), registry));
    const kind = h("select", { id: "package-source", onchange() {
      local.hidden = kind.value !== "local";
      remote.hidden = !local.hidden;
      registry.disabled = remote.hidden;
    } }, h("option", { value: "local" }, "Folder"), h("option", { value: "registry" }, "Public registry"));
    ask({
      title: plugin ? `Install a version of ${nameOf(plugin)}` : "Add from a package",
      content: [h("label", { for: kind.id }, "Where it comes from"), kind, local, remote],
      label: "Review package",
      act() {
        const body = kind.value === "registry"
          ? { kind: "public-registry", packageName: name.value.trim(), version: version.value.trim(), registryUrl: registry.value.trim() }
          : { kind: "local", directory: folder.value.trim() };
        if (Object.values(body).some((value) => !value)) return "Fill in every field to review the package.";
        navigate(plugin ? `${pluginAddress(plugin.pluginId)}/update` : ADD_PACKAGE, { state: { from: body } });
      },
    });
  }
  function refusal(answer) {
    const error = answer.body?.error;
    const names = (error?.names ?? []).map((id) => installed().servers?.find(({ agentId }) => agentId === id)?.name ?? id);
    if (error?.reason === "stale_confirmation") return "The package or its places changed. Close this and review it again.";
    return [error?.message ?? "Kiroshi could not install this version. Try again.", names.length ? ` (${listed(names)})` : ""];
  }
  function kept(plugin, version) {
    const change = { kind: "plugin.pin", pluginId: plugin.pluginId, version };
    ask({ title: `Install ${nameOf(plugin)} ${version}?`, content: [h("p", {}, "This uses the copy already on the Controller.")], label: `Install ${version}`,
      act: () => applyChange(change, request, installed(), refresh, refusal) });
  }
  return { open, kept };
}
