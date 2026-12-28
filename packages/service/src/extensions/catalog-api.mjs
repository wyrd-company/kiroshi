import { acceptsVersion, API_VERSION, API_VERSION_HEADER, isApiValue, stagedPluginIn } from "@wyrd-company/kiroshi-service-contract";

import { apiErrorHttpStatus } from "../plugins/dispatcher.mjs";
import { PluginLifecycleError } from "../plugins/manager.mjs";
import { createNpmCatalog } from "../plugins/npm-catalog.mjs";
import { isNpmPackageName, NPM_REGISTRY, PackageSourceError } from "../plugins/sources.mjs";

const CATALOG_VERSION = "1.2";
const VERSION_HEADER = API_VERSION_HEADER.toLowerCase();

export function createCatalogApi({ adding, plugins, authenticate, malformed, RequestError }) {
  const npm = createNpmCatalog();
  const failure = (error) => new RequestError(apiErrorHttpStatus(error), error);

  function requireVersion(request) {
    const version = request.headers[VERSION_HEADER];
    if (typeof version !== "string" || !acceptsVersion(API_VERSION, version) || !acceptsVersion(version, CATALOG_VERSION)) {
      throw failure({ code: "unsupported_version", message: `Published plugins require Kiroshi API ${CATALOG_VERSION}.`, reason: "api", supported: [API_VERSION] });
    }
  }

  function requireOwner(user) {
    if (user.owner !== true) throw failure({ code: "denied", reason: "not_owner", message: "Only a service owner can read or stage published plugins." });
  }

  return {
    async list(request) {
      requireVersion(request);
      requireOwner(authenticate(request).user);
      const query = (new URL(request.url, "http://service").searchParams.get("query") ?? "").trim();
      if (query.length > 250) throw malformed("Search for published plugins using at most 250 characters.");
      return [200, await npm.list(query)];
    },

    async stage(request, user, body) {
      requireVersion(request);
      requireOwner(user);
      if (!isApiValue("PluginStageRequest", body) || body.source !== "npm" || !isNpmPackageName(body.packageName)) {
        throw malformed("Send { source: 'npm', packageName, version } with an npm package name and an exact version.");
      }

      const { packageName, version } = body;
      let staged;
      let plugin;
      try {
        const release = await npm.get(packageName, version);
        plugin = release.plugin;
        staged = await plugins.stagePackage(user, { kind: "public-registry", registryUrl: NPM_REGISTRY, packageName, version }, { npmMetadata: release.metadata, published: { owner: plugin.owner, ...(plugin.repository && { repository: plugin.repository }) } });
      } catch (error) {
        if (error instanceof PackageSourceError && error.code === "source_unreachable") {
          throw failure({ code: "unavailable", reason: "source_unreachable", message: "npm is not available right now. Try again.", target: { kind: "controller" } });
        }
        if (error instanceof PackageSourceError && error.code === "unknown_version") {
          throw failure({ code: "refused", reason: "unknown_version", message: error.message, names: [`${packageName}@${version}`] });
        }
        if (error instanceof PluginLifecycleError && error.details.reason === "incompatible_upgrade") {
          throw failure({ code: "refused", reason: "incompatible_upgrade", message: error.message, names: error.details.names });
        }
        if ((error instanceof PackageSourceError && error.code === "invalid_package") || (error instanceof PluginLifecycleError && error.code === "invalid_input")) {
          throw failure({ code: "refused", reason: "invalid_package", message: "The npm package could not be staged as a Kiroshi plugin.", names: [packageName] });
        }
        throw error;
      }

      const { stagedId, manifest, exposure } = staged;
      const controllerReach = exposure.kind === "account" ? { kind: "account", stores: exposure.stores } : { kind: "host-operations" };
      const { suggestedRequired = [], settings } = manifest.configuration ?? {};
      return [201, stagedPluginIn({
        stagedId,
        plugin,
        access: manifest.access,
        suggestedRequired: suggestedRequired.map((key) => ({ key, ...(settings[key].title !== undefined && { title: settings[key].title }) })),
        hasFrontend: manifest.frontend !== undefined,
        ...(manifest.backend && { controllerReach }),
        ...adding.review(user, stagedId),
      }, request.headers[VERSION_HEADER])];
    },
  };
}
