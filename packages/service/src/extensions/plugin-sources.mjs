// Where the Controller finds plugins: npm, and each GitHub organization that a service owner adds with a
// token. The token is a stored secret. It goes to GitHub alone, and no answer holds it.
import { join } from "node:path";

import { createGithubCatalog } from "../plugins/github-catalog.mjs";
import { PackageSourceError } from "../plugins/sources.mjs";
import { readRecord, writeRecord } from "./store.mjs";
import { StoredSecretError } from "./stored-secrets.mjs";

export const SOURCES_FILE = "plugin-sources.json";

const isFailure = (error) => error instanceof PackageSourceError || error instanceof StoredSecretError;
/** What the list says of a source that failed: `refused` when an owner has to give it another token. */
const stateOf = ({ code }) => (code === "source_refused" || code === "refused" ? "refused" : "unreachable");

/** - `npm` lists npm, as createNpmCatalog makes it. - `secrets` keeps the tokens, as createStoredSecrets makes it. */
export function createPluginSources({ dir, npm, secrets, controllerRuntime = null, clock = Date.now, log = () => {} }) {
  const file = join(dir, SOURCES_FILE);
  /** How the token of each organization is kept, by the organization's name in lowercase. */
  let tokens = new Map(Object.entries(readRecord(file, {}).tokens ?? {}));
  /** What lists each source, npm first. */
  const catalogs = new Map([["npm", npm]]);

  function save(organization, token) {
    const next = new Map(tokens);
    if (token === undefined) next.delete(organization);
    else next.set(organization, token);
    writeRecord(file, { tokens: Object.fromEntries(next) });
    tokens = next;
  }

  const kept = (organization) => () => secrets.read("github", organization, tokens.get(organization) ?? {});
  // Without a secret, a record only says what Kiroshi may have left in OpenBao before it stopped.
  for (const [organization, token] of tokens) if (secrets.describe(token) !== null) catalogs.set(`github:${organization}`, createGithubCatalog({ organization, token: kept(organization), controllerRuntime, clock }));

  let turn = Promise.resolve();
  /** One change at a time, because each reads what OpenBao holds before it writes there. */
  function inTurn(change) {
    const done = turn.then(change);
    turn = done.catch(() => {});
    return done;
  }

  function requireSource(organization) {
    if (!catalogs.has(`github:${organization}`)) throw new PackageSourceError("unknown_source", `The organization \`${organization}\` is none of the sources.`);
  }
  const shown = (organization) => ({ source: `github:${organization}`, token: secrets.describe(tokens.get(organization)) });

  /** Lists an organization with a token, and keeps the token once that works. Until then, nothing changes. */
  async function use(organization, entry) {
    const value = await secrets.entered("github", organization, entry);
    let token = async () => value;
    const catalog = createGithubCatalog({ organization, token: () => token(), controllerRuntime, clock });
    await catalog.list("");
    const held = tokens.get(organization);
    save(organization, await secrets.keep("github", organization, entry, held, (record) => save(organization, record)));
    if (tokens.get(organization).unused) save(organization, await secrets.retire("github", organization, tokens.get(organization)));
    token = kept(organization);
    catalogs.set(`github:${organization}`, catalog);
    return shown(organization);
  }

  /**
   * The organization that a package's full name belongs to, unless GitHub says that it has no such package. When
   * GitHub does not say, npm must not hear the name either, because it can be private.
   */
  async function ownerOf(name) {
    const source = `github:${/^@([^/]+)\/./u.exec(name)?.[1]}`;
    const catalog = catalogs.get(source);
    if (!catalog) return undefined;
    try {
      return (await catalog.latest(name)) && source;
    } catch (error) {
      if (!isFailure(error)) throw error;
      return source;
    }
  }

  return {
    /** What lists a source, or undefined when it is none. */
    catalogOf: (source) => catalogs.get(source),

    /** The sources as the contract's `PluginSourceList`. */
    describe: () => ({ sources: [...catalogs.keys()].map((source) => (source === "npm" ? { source } : shown(source.slice("github:".length)))), keepsTokens: secrets.destination("github") }),

    /**
     * The published plugins that match, as the contract's `PluginCatalog`, from every source or from `only` one. A
     * source that fails leaves the others listed. The full name of an organization's package is asked of that
     * organization alone, and of the others when GitHub has no such package.
     */
    async list(query, only) {
      if (only === undefined) {
        const name = query.toLowerCase();
        const owner = await ownerOf(name);
        if (owner) return this.list(name, owner);
      }
      const asked = [...catalogs].filter(([source]) => only === undefined || source === only);
      const answers = await Promise.all(asked.map(async ([source, catalog]) => {
        try {
          return { source, state: "listed", plugins: await catalog.list(query) };
        } catch (error) {
          if (!isFailure(error)) throw error;
          log("plugin-source-failed", { source, reason: error.code, message: error.message });
          return { source, state: stateOf(error), plugins: [] };
        }
      }));
      // An owner's own organizations before npm, which lists what everybody publishes.
      return { sources: answers.map(({ source, state }) => ({ source, state })), plugins: [...answers.slice(1), ...answers.slice(0, 1)].flatMap(({ plugins }) => plugins) };
    },

    /** Adds an organization with its token, a `SecretEntry`. The caller has checked for an owner, here and below. */
    add: (actor, organization, entry) =>
      inTurn(async () => {
        if (catalogs.has(`github:${organization}`)) throw new PackageSourceError("source_exists", `The organization \`${organization}\` is one of the sources already.`);
        const source = await use(organization, entry);
        log("plugin-source-added", { owner: actor.userId, source: source.source });
        return source;
      }),

    /** Gives an organization another token. The old one stays in use until listing with the new one works. */
    setToken: (actor, organization, entry) =>
      inTurn(async () => {
        requireSource(organization);
        const source = await use(organization, entry);
        log("plugin-source-token-changed", { owner: actor.userId, source: source.source });
        return source;
      }),

    /** Removes an organization and its token. The plugins that came from it stay installed. */
    remove: (actor, organization) =>
      inTurn(async () => {
        requireSource(organization);
        await secrets.remove("github", organization, tokens.get(organization));
        save(organization, undefined);
        catalogs.delete(`github:${organization}`);
        log("plugin-source-removed", { owner: actor.userId, source: `github:${organization}` });
      }),
  };
}
