import { acceptsVersion, API_VERSION, API_VERSION_HEADER, comparePackageVersions, isApiValue, stagedPluginIn } from "@wyrd-company/kiroshi-service-contract";

import { apiErrorHttpStatus } from "../plugins/dispatcher.mjs";
import { PluginLifecycleError } from "../plugins/manager.mjs";
import { isNpmPackageName, NPM_REGISTRY, PackageSourceError } from "../plugins/sources.mjs";
import { isFromNpm } from "./updates.mjs";

/** The API versions that brought the published plugins and the updates of installed ones. */
const CATALOG_VERSION = "1.2";
const UPDATE_VERSION = "1.3";
const VERSION_HEADER = API_VERSION_HEADER.toLowerCase();

/** `peopleUsing` gives the people who use an installed plugin, with what each approved. */
export function createCatalogApi({ npm, adding, plugins, peopleUsing, authenticate, malformed, RequestError }) {
  const failure = (error) => new RequestError(apiErrorHttpStatus(error), error);
  const refused = (reason, names, message) => failure({ code: "refused", reason, message, names });

  function requireVersion(request, since) {
    const version = request.headers[VERSION_HEADER];
    if (typeof version !== "string" || !acceptsVersion(API_VERSION, version) || !acceptsVersion(version, since)) {
      throw failure({ code: "unsupported_version", message: `This request requires Kiroshi API ${since}.`, reason: "api", supported: [API_VERSION] });
    }
  }

  function requireOwner(user) {
    if (user.owner !== true) throw failure({ code: "denied", reason: "not_owner", message: "Only a service owner can read or stage published plugins." });
  }

  /** Stages a version from npm and answers the part that adding and updating it share. A package that must hold a certain plugin is refused when it holds another. */
  async function stageFromNpm(user, packageName, version, pluginId) {
    let staged;
    let plugin;
    try {
      const release = await npm.get(packageName, version);
      plugin = release.plugin;
      if (pluginId !== undefined && plugin.pluginId !== pluginId) throw new PackageSourceError("invalid_package", "That version holds another plugin.");
      staged = await plugins.stagePackage(user, { kind: "public-registry", registryUrl: NPM_REGISTRY, packageName, version }, { npmMetadata: release.metadata, published: { owner: plugin.owner, ...(plugin.repository && { repository: plugin.repository }) } });
    } catch (error) {
      if (error instanceof PackageSourceError && error.code === "source_unreachable") {
        throw failure({ code: "unavailable", reason: "source_unreachable", message: "npm is not available right now. Try again.", target: { kind: "controller" } });
      }
      if (error instanceof PackageSourceError && error.code === "unknown_version") throw refused("unknown_version", [`${packageName}@${version}`], error.message);
      if (error instanceof PluginLifecycleError && error.details.reason === "incompatible_upgrade") throw refused("incompatible_upgrade", error.details.names, error.message);
      if ((error instanceof PackageSourceError && error.code === "invalid_package") || (error instanceof PluginLifecycleError && error.code === "invalid_input")) {
        throw refused("invalid_package", [packageName], "The npm package could not be staged as a Kiroshi plugin.");
      }
      throw error;
    }

    const { stagedId, manifest, exposure } = staged;
    const controllerReach = exposure.kind === "account" ? { kind: "account", stores: exposure.stores } : { kind: "host-operations" };
    return { stagedId, plugin, hasFrontend: manifest.frontend !== undefined, ...(manifest.backend && { controllerReach }), access: manifest.access };
  }

  /** The installed plugin that a version is newer than. */
  function updatable({ pluginId, version }) {
    const installed = plugins.getInstalledPlugin(pluginId);
    if (!installed) throw refused("unknown_plugin", [pluginId], "This plugin is not installed any more.");
    if (comparePackageVersions(version, installed.version) <= 0) throw refused("incompatible_upgrade", [`${pluginId}@${installed.version}`], `Version ${version} is not newer than the installed version ${installed.version}.`);
    return installed;
  }

  return {
    async list(request) {
      requireVersion(request, CATALOG_VERSION);
      requireOwner(authenticate(request).user);
      const query = (new URL(request.url, "http://service").searchParams.get("query") ?? "").trim();
      if (query.length > 250) throw malformed("Search for published plugins using at most 250 characters.");
      return [200, await npm.list(query)];
    },

    async stage(request, user, body) {
      requireVersion(request, CATALOG_VERSION);
      requireOwner(user);
      if (!isApiValue("PluginStageRequest", body) || body.source !== "npm" || !isNpmPackageName(body.packageName)) {
        throw malformed("Send { source: 'npm', packageName, version } with an npm package name and an exact version.");
      }
      const staged = await stageFromNpm(user, body.packageName, body.version);
      const { suggestedRequired = [], settings } = plugins.staged(staged.stagedId).manifest.configuration ?? {};
      return [201, stagedPluginIn({
        ...staged,
        suggestedRequired: suggestedRequired.map((key) => ({ key, ...(settings[key].title !== undefined && { title: settings[key].title }) })),
        ...adding.review(user, staged.stagedId),
      }, request.headers[VERSION_HEADER])];
    },

    /** Stages a newer version of an installed plugin from where the plugin came from. */
    async stageUpdate(request, user, body) {
      requireVersion(request, UPDATE_VERSION);
      requireOwner(user);
      if (!isApiValue("PluginUpdateStageRequest", body)) throw malformed("Send { pluginId, version } with an installed plugin and an exact version.");
      const { source } = updatable(body).pinned;
      if (!isFromNpm(source)) throw refused("unknown_version", [`${body.pluginId}@${body.version}`], "This plugin did not come from npm. Stage its newer version from where it came from.");
      const staged = await stageFromNpm(user, source.packageName, body.version, body.pluginId);
      // Somebody else can update or remove the plugin while npm answers.
      return [201, { ...staged, ...adding.reviewUpdate(user, staged.stagedId, peopleUsing(updatable(body))) }];
    },
  };
}
