import { acceptsVersion, API_VERSION, API_VERSION_HEADER, comparePackageVersions, definesPluginRequest, isApiValue, catalogIn, stagedPluginIn, stagedUpdateIn } from "@wyrd-company/kiroshi-service-contract";

import { apiErrorHttpStatus } from "../plugins/dispatcher.mjs";
import { disclosureOf, wordsOf } from "../plugins/listing.mjs";
import { PluginLifecycleError } from "../plugins/manager.mjs";
import { GITHUB, isNpmPackageName, NPM, NPM_REGISTRY, PackageSourceError, sourceOf } from "../plugins/sources.mjs";

/** The API versions that brought the published plugins and the updates of installed ones. */
const CATALOG_VERSION = "1.2";
const UPDATE_VERSION = "1.3";
const VERSION_HEADER = API_VERSION_HEADER.toLowerCase();

const isOrganization = (source) => source.startsWith("github:");
const organizationOf = (source) => source.slice("github:".length);

export function createCatalogApi({ sources, adding, plugins, authenticate, malformed, RequestError }) {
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

  /** What a source refused or could not answer, as the API says it, or the error itself when it is about something else. */
  function answered(error, source) {
    if (!(error instanceof PackageSourceError)) return error;
    const site = isOrganization(source) ? GITHUB : NPM;
    switch (error.code) {
      case "source_unreachable":
        return failure({ code: "unavailable", reason: "source_unreachable", message: `${site.title} is not available right now. Try again.`, target: { kind: "controller" } });
      case "source_refused":
        return refused("source_refused", [source], `GitHub knows no organization \`${organizationOf(source)}\`, or the token cannot read its packages.`);
      case "source_exists":
      case "unknown_source":
        return refused(error.code, [source], error.message);
      default:
        return error;
    }
  }

  const changeSource = async (organization, change) => {
    try {
      return await change();
    } catch (error) {
      throw answered(error, `github:${organization}`);
    }
  };

  /** Stages a version from a source and answers the part that adding and updating it share. A package that must hold a certain plugin is refused when it holds another. */
  async function stageFrom(source, user, packageName, version, pluginId) {
    let staged;
    let release;
    try {
      const catalog = sources.catalogOf(source);
      if (!catalog) throw new PackageSourceError("unknown_source", `\`${organizationOf(source)}\` is none of the sources that plugins come from.`);
      release = await catalog.get(packageName, version);
      const { plugin } = release;
      if (pluginId !== undefined && plugin.pluginId !== pluginId) throw new PackageSourceError("invalid_package", "That version holds another plugin.");
      const from = isOrganization(source) ? { kind: "github-organization", organization: organizationOf(source) } : { kind: "public-registry", registryUrl: NPM_REGISTRY };
      const published = { owner: plugin.owner, ...(plugin.repository && { repository: plugin.repository }) };
      staged = await plugins.stagePackage(user, { ...from, packageName, version }, { metadata: release.metadata, token: await catalog.token?.(), published });
    } catch (error) {
      if (error instanceof PackageSourceError && error.code === "unknown_version") throw refused("unknown_version", [`${packageName}@${version}`], error.message);
      if (error instanceof PackageSourceError && error.code === "incompatible_upgrade") {
        if (pluginId !== undefined && error.pluginId !== undefined && error.pluginId !== pluginId) {
          throw refused("invalid_package", [packageName], "The package could not be staged as a Kiroshi plugin.");
        }
        throw refused("incompatible_upgrade", [error.pluginId ?? packageName], error.message);
      }
      if (error instanceof PluginLifecycleError && error.details.reason === "incompatible_upgrade") throw refused("incompatible_upgrade", error.details.names, error.message);
      if ((error instanceof PackageSourceError && error.code === "invalid_package") || (error instanceof PluginLifecycleError && error.code === "invalid_input")) {
        throw refused("invalid_package", [packageName], "The package could not be staged as a Kiroshi plugin.");
      }
      throw answered(error, source);
    }

    const { stagedId, manifest } = staged;
    // The package is what gets installed, so it says what the plugin is called, whatever its source says of it.
    const { title: _title, description: _description, uses: _uses, icon: _icon, connections: _connections, ...published } = release.plugin;
    const plugin = { ...published, ...disclosureOf(manifest), ...wordsOf(manifest, release.metadata.description) };
    return { stagedId, plugin, ...partsOf(staged) };
  }

  /** What an owner reads of a package before it is added: whether it has a part in T3 Code, and what its backend's code can read on the Controller. */
  function partsOf({ manifest, exposure }) {
    const controllerReach = exposure.kind === "account" ? { kind: "account", stores: exposure.stores } : { kind: "host-operations" };
    return { hasFrontend: manifest.frontend !== undefined, ...(manifest.backend && { controllerReach }) };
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
      const params = new URL(request.url, "http://service").searchParams;
      const query = (params.get("query") ?? "").trim();
      if (query.length > 250) throw malformed("Search for published plugins using at most 250 characters.");
      // An earlier version knows npm alone, and does not wait for another source.
      const source = acceptsVersion(request.headers[VERSION_HEADER], UPDATE_VERSION) ? (params.get("source") ?? undefined) : "npm";
      return [200, catalogIn(await sources.list(query, source), request.headers[VERSION_HEADER])];
    },

    async stage(request, user, body) {
      requireVersion(request, CATALOG_VERSION);
      requireOwner(user);
      if (!isApiValue("PluginStageRequest", body) || !isNpmPackageName(body.packageName)) {
        throw malformed("Send { source, packageName, version } with a source of the list, an npm package name and an exact version.");
      }
      if (!definesPluginRequest(request.headers[VERSION_HEADER], body)) throw malformed("Staging a package of a GitHub organization needs Kiroshi API 1.3.");
      const staged = await stageFrom(body.source, user, body.packageName, body.version);
      return [201, stagedPluginIn({ ...staged, ...adding.review(user, staged.stagedId) }, request.headers[VERSION_HEADER])];
    },

    /**
     * Stages a package that no source lists, from a folder or another registry. It answers what the same
     * pages need as for a listed one: `installed` when the plugin is there from the same place, and what
     * an update changes when the package is newer. `again` says that a folder has the installed version
     * again, which installs as an update of its own.
     */
    async stageUnlisted(user, source, controllerModel) {
      const report = await plugins.stagePackage(user, source, { controllerModel });
      const { stagedId, manifest } = report;
      const { pluginId, packageName, version } = manifest;
      const entry = plugins.staged(stagedId);
      const installed = plugins.hasSameOrigin(entry) ? plugins.getInstalledPlugin(pluginId).version : undefined;
      const plugin = { packageName, version, pluginId, ...disclosureOf(manifest), ...wordsOf(manifest, entry.description) };
      const isNewer = installed !== undefined && comparePackageVersions(version, installed) > 0;
      const again = isNewer && report.source.kind === "local" && report.source.version !== undefined;
      return [201, { ...report, plugin, ...partsOf(report), ...(installed && { installed }), ...(again && { again }), ...(isNewer ? adding.reviewUpdate(user, stagedId) : adding.review(user, stagedId)) }];
    },

    /** Stages a newer version of an installed plugin from where the plugin came from. */
    async stageUpdate(request, user, body) {
      requireVersion(request, UPDATE_VERSION);
      requireOwner(user);
      if (!isApiValue("PluginUpdateStageRequest", body)) throw malformed("Send { pluginId, version } with an installed plugin and an exact version.");
      const { pinned } = updatable(body);
      const source = sourceOf(pinned.source);
      if (!source) throw refused("unknown_version", [`${body.pluginId}@${body.version}`], "This plugin did not come from a source that Kiroshi lists. Stage its newer version from where it came from.");
      const staged = await stageFrom(source, user, pinned.source.packageName, body.version, body.pluginId);
      // Somebody else can update or remove the plugin while the source answers.
      const installed = updatable(body);
      return [201, stagedUpdateIn({ ...staged, ...adding.reviewUpdate(user, staged.stagedId) }, installed.pinned.manifest.uses, request.headers[VERSION_HEADER])];
    },

    /** Changes where plugins are listed from. The caller has checked for an owner, here and below. */
    async addSource(user, body) {
      if (!isApiValue("PluginSourceAdd", body)) throw malformed("Send a PluginSourceAdd: { organization, token }, with the token as { value } or as { path, key }.");
      const organization = body.organization.toLowerCase();
      return changeSource(organization, () => sources.add(user, organization, body.token));
    },

    async setSourceToken(user, organization, body) {
      if (!isApiValue("PluginSourceToken", body)) throw malformed("Send a PluginSourceToken: { token }, with the token as { value } or as { path, key }.");
      return changeSource(organization, () => sources.setToken(user, organization, body.token));
    },

    async removeSource(user, organization) {
      await changeSource(organization, () => sources.remove(user, organization));
      return sources.describe();
    },
  };
}
