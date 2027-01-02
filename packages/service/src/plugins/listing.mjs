// What the lists of the sources share: how long an answer holds, which version of a package they show,
// and what they say of it.
import { checkManifestCompatibility, isApiValue } from "@wyrd-company/kiroshi-service-contract";

/** The keyword that a plugin's package carries, by which a source finds it. */
export const KEYWORD = "kiroshi-plugin";
const CACHE_TTL_MS = 15 * 60 * 1000;

export const hasKeyword = ({ keywords }) => Array.isArray(keywords) && keywords.includes(KEYWORD);

/** The same public details for a listing, a downloaded package and the installed version. */
export function disclosureOf({ uses, icon, connections }, { includeConnections = true } = {}) {
  return { uses, ...(icon && { icon }), ...(includeConnections && connections?.length && { connections: connections.map(({ name, title }) => ({ name, title })) }) };
}

function plainText(value, length) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, " ").trim().slice(0, length).toWellFormed();
  return text || undefined;
}

function packageOwner(packageName, packument) {
  if (packageName.startsWith("@")) return { kind: "scope", name: packageName.slice(1, packageName.indexOf("/")) };
  if (!Array.isArray(packument.maintainers)) return undefined;
  const names = [...new Set(packument.maintainers.map((entry) => plainText(entry?.name, 214)).filter(Boolean))];
  if (names.length) return { kind: "maintainers", names };
}

/** Keeps what `read` resolves to under a key, for 15 minutes unless `forMs` says otherwise. A failure is not kept. */
export function createCache(clock) {
  return function cached(entries, key, limit, read, forMs = CACHE_TTL_MS) {
    const previous = entries.get(key);
    if (previous?.expires > clock()) return previous.result;
    entries.delete(key);
    if (entries.size >= limit) entries.delete(entries.keys().next().value);
    const entry = { expires: clock() + forMs, result: read() };
    entries.set(key, entry);
    entry.result.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    return entry.result;
  };
}

/** One version in what a registry says of a package, the `latest` one unless another is asked for, or undefined when it is not there. */
export function releaseIn(name, packument, requestedVersion) {
  const version = requestedVersion ?? packument?.["dist-tags"]?.latest;
  if (!isApiValue("PackageVersion", version)) return undefined;
  const metadata = packument?.versions?.[version];
  if (!metadata) return undefined;
  return { metadata, version, owner: packageOwner(name, packument), publishedAt: packument.time?.[version] };
}

/** What a plugin is called and does, as its checked manifest says. The package says the second when the manifest does not. */
export function wordsOf({ configuration }, packageDescription) {
  const title = plainText(configuration?.title, 100);
  const description = plainText(configuration?.description, 500) ?? plainText(packageDescription, 500);
  return { ...(title && { title }), ...(description && { description }) };
}

/**
 * Classifies one published release's metadata:
 * - `{ status: "ok", plugin }` when it publishes a valid `PublishedPlugin` for `name` at `version`;
 * - `{ status: "requires_newer_kiroshi", pluginId, message }` when the only incompatibility is an unknown manifest field or newer contract version;
 * - `{ status: "invalid" }` when it is not a plugin, belongs to another package/version, or is malformed.
 */
export function inspectPublishedRelease(source, name, { metadata, version, owner, publishedAt }, controllerRuntime = null) {
  if (!metadata || typeof metadata !== "object" || metadata.name !== name || metadata.version !== version) return { status: "invalid" };
  const compat = checkManifestCompatibility(metadata, controllerRuntime);
  if (compat.status === "invalid") return { status: "invalid" };
  if (compat.status === "requires_newer_kiroshi") return { status: "requires_newer_kiroshi", pluginId: compat.pluginId, message: compat.message };
  const { manifest } = compat;
  const plugin = { source, packageName: name, version, publishedAt, pluginId: manifest.pluginId, owner, ...disclosureOf(manifest) };
  if (!isApiValue("PublishedPlugin", plugin)) return { status: "invalid" };
  return { status: "ok", plugin: { ...plugin, ...wordsOf(manifest, metadata.description) } };
}

/** Annotates a `latest` release with `requiresNewerKiroshi` when its manifest only fails compatibility with `controllerRuntime`. */
export function latestCompatibility(name, { metadata, version, publishedAt }, controllerRuntime = null) {
  const base = { version, publishedAt };
  if (!controllerRuntime || !metadata || typeof metadata !== "object" || metadata.name !== name || metadata.version !== version) return base;
  const compat = checkManifestCompatibility(metadata, controllerRuntime);
  if (compat.status === "requires_newer_kiroshi") return { ...base, requiresNewerKiroshi: true, pluginId: compat.pluginId };
  return base;
}

/** A version as the contract's `PublishedPlugin`, or undefined when its `metadata` is no plugin's or another package's. */
export function publishedPlugin(source, name, release) {
  const inspected = inspectPublishedRelease(source, name, release);
  return inspected.status === "ok" ? inspected.plugin : undefined;
}
