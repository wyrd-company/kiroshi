// A package the owner supplies directly, or a newer release still on disk.
import { ask, h } from "./dom.js";
import { applyChange, exposureList } from "./placement.js";
import { pluginAddress } from "./pieces.js";
import { listed, nameOf } from "./words.js";

export function packageActions({ request, installed, navigate, refresh, usesPanel }) {
  const input = (id, placeholder, type = "text") => h("input", { id, type, placeholder });
  function open(plugin) {
    const folder = input("package-folder", "/srv/plugins/example");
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
      async act() {
        const body = kind.value === "registry"
          ? { kind: "public-registry", packageName: name.value.trim(), version: version.value.trim(), registryUrl: registry.value.trim() }
          : { kind: "local", directory: folder.value.trim() };
        if (Object.values(body).some((value) => !value)) return "Fill in every field to review the package.";
        const answer = await request("plugins/stage", { method: "POST", body });
        if (!answer.ok) return answer.body?.error?.message ?? "Could not fetch the package. Check the source and try again.";
        const { manifest, targetExposure, stagedId, trustChange } = answer.body;
        const { pluginId, version: next } = manifest;
        if (plugin && pluginId !== plugin.pluginId) return `This package is for ${pluginId}. Choose a package for ${nameOf(plugin)}.`;
        const current = installed().plugins.find((item) => item.pluginId === pluginId);
        if (!plugin && current) return ["Already installed. ", h("a", { href: `${pluginAddress(pluginId)}/versions` }, "Open Versions")];
        ask({
          title: `${nameOf(manifest)} ${next}`,
          content: [h("p", {}, manifest.packageName), usesPanel(manifest),
            ...(manifest.backend?.runtime === "javascript" ? [h("p", {}, "Kiroshi checks this code by running it with the Controller’s own rights.")] : []),
            ...(trustChange.runtimeChanged ? [h("p", {}, `The runtime changes from ${trustChange.previousRuntime ?? "none"} to ${trustChange.nextRuntime ?? "none"}.`)] : []),
            targetExposure.length ? exposureList(targetExposure, installed()) : h("p", {}, current ? "No new places will run this version." : "Choose where it runs after adding it.")],
          label: current ? `Install ${next}` : "Add plugin",
          async act() {
            const saved = await request("plugins/trust", { method: "POST", body: { stagedId, confirm: targetExposure, confirmRuntimeChange: trustChange.runtimeChanged } });
            if (!saved.ok) return refusal(saved);
            navigate(pluginAddress(pluginId));
          },
        });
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
