// The secrets that service owners enter while the Controller runs: the token of a GitHub organization
// and the credential of a connection. They are kept in OpenBao or Vault when the Controller has a
// top-level `vault` connection, and in its own store otherwise.
//
// A record says how one secret is kept. Whatever uses the secret saves the record in its own private
// file, beside what belongs to it, such as the address a credential is for:
// - `{ value }`: the Controller keeps the secret itself.
// - `{ server, namespace, mount, path, key }`: an owner named a secret that OpenBao holds.
// - the same with a `version`: Kiroshi wrote it. Kiroshi replaces and deletes that version alone.
// - `unfinished`, beside these or alone: the place and the version that Kiroshi was writing when the
//   record was saved. OpenBao may hold that version or not.
import { createVaultClient, VaultRefusedError } from "../config/index.mjs";

/** For each kind of secret, the key it has in OpenBao and what an error calls the thing it is for. */
const KINDS = {
  connections: { key: "credential", called: (name) => name },
  github: { key: "token", called: (name) => `github:${name}` },
};

/** Why a secret was not kept, read or deleted, as the API answers it. It never holds the secret. */
export class StoredSecretError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "StoredSecretError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const refused = (reason, names, message) => new StoredSecretError(409, "refused", message, { reason, names });
const tidy = (path) => path.split("/").filter(Boolean).join("/");
const sameServer = (a, b) => a.server === b.server && a.namespace === b.namespace;
const samePlace = (a, b) => sameServer(a, b) && a.mount === b.mount && a.path === b.path;
/** What Kiroshi wrote for a record, or may have written. */
const writtenFor = (record) => [record, record?.unfinished].filter((at) => at?.version !== undefined);

export function createStoredSecrets({ vault = null, log = () => {} } = {}) {
  const client = vault && createVaultClient(vault);
  const home = vault && { server: client.server.canonical, ...(vault.namespace && { namespace: vault.namespace }) };
  const pathOf = (...names) => [tidy(vault["write-path"]), ...names].filter(Boolean).join("/");

  /** Asks OpenBao, and turns a failure into what the API answers. The log gets the cause. */
  async function ask(names, whenRefused, requests) {
    try {
      return await requests();
    } catch (error) {
      if (error instanceof StoredSecretError) throw error;
      log("stored-secret-failed", { names, message: error.message });
      if (error instanceof VaultRefusedError) throw whenRefused(error);
      throw new StoredSecretError(503, "unavailable", "Kiroshi cannot reach OpenBao, or cannot log in there. Try again later.", { reason: "secrets_unreachable", target: { kind: "controller" } });
    }
  }

  async function open(record, names) {
    const unreadable = (message) => refused("secret_unreadable", names, message);
    if (!home || !sameServer(record, home)) throw unreadable(`This Controller is not connected to ${record.server}, which keeps the secret.`);
    const { value, version } = await ask(names, () => unreadable(`Kiroshi can read no secret at \`${record.mount}/${record.path}\` with the key \`${record.key}\`.`), () => client.readSecret(record));
    // This secret may be for another address than the one saved beside the record.
    if (record.unfinished && samePlace(record, record.unfinished) && version >= record.unfinished.version) throw unreadable("The last change of this secret did not finish. Enter it again.");
    return value;
  }

  /** Deletes what Kiroshi wrote for a record where it is still the latest version, except at `place`, which stays in use. */
  async function withdraw(record, names, place = null) {
    for (const written of writtenFor(record)) {
      if (place && samePlace(written, place)) continue;
      const { server, mount, path } = written;
      if (!home || !sameServer(written, home)) {
        log("stored-secret-left", { names, server, mount, path });
        continue;
      }
      await ask(names, () => refused("secret_refused", names, `OpenBao does not let Kiroshi delete the secret at \`${mount}/${path}\`. Delete it there, then try again.`), async () => {
        const latest = await client.readVersion(written);
        if (latest.version === written.version && latest.data !== null) await client.deleteVersion(written);
      });
    }
  }

  return {
    /** Where the next secret of a kind goes, as the contract's `SecretDestination`. */
    destination: (kind, ...name) => (vault ? { kept: "vault", mount: tidy(vault.mount), path: pathOf(kind, ...name) } : { kept: "controller" }),

    /** How a secret is kept, as the contract's `StoredSecret`, or null when there is none. */
    describe(record) {
      if (record?.value !== undefined) return { kept: "controller" };
      if (record?.key === undefined) return null;
      const { mount, path, key } = record;
      return { kept: "vault", mount, path, key };
    },

    /** The secret as it is now. Nothing here remembers it, so one replaced or deleted in OpenBao counts at once. */
    read: (kind, name, record) => (record.value !== undefined ? Promise.resolve(record.value) : open(record, [KINDS[kind].called(name)])),

    /**
     * Keeps what an owner entered, a `SecretEntry`, instead of what `held` says, and resolves to the new
     * record. When it fails, `held` still counts. `save` has to save the record it is given at once: the
     * Controller can stop between OpenBao's write and its own, and then knows what it left there.
     */
    async keep(kind, name, entry, held, save) {
      const names = [KINDS[kind].called(name)];
      if (entry.value === undefined) {
        if (!vault) throw refused("secret_unreadable", names, "This Controller is not connected to OpenBao. Enter the secret itself.");
        const named = { ...home, mount: tidy(entry.mount ?? vault.mount), path: tidy(entry.path), key: entry.key };
        await open(named, names);
        await withdraw(held, names, named);
        return named;
      }
      if (!vault) {
        await withdraw(held, names);
        return { value: entry.value };
      }

      const place = { ...home, mount: tidy(vault.mount), path: pathOf(kind, name) };
      const where = `\`${place.mount}/${place.path}\``;
      const cannotWrite = () => refused("secret_refused", names, `Kiroshi may only read ${where} in OpenBao. Save the secret there yourself, or anywhere else Kiroshi can read, and enter its path and key.`);
      const notOurs = () => refused("secret_changed", names, `OpenBao holds a secret at ${where} that Kiroshi did not write, so it stays. Change it there, or enter its path and key to use it.`);
      const latest = await ask(names, cannotWrite, async () => {
        if (!(await client.keepsVersions(place.mount))) throw refused("secret_refused", names, `Kiroshi writes secrets only to KV version 2, and \`${place.mount}\` is version 1. Save the secret in OpenBao yourself, and enter its path and key.`);
        return client.readVersion(place);
      });
      if (latest.data !== null && !writtenFor(held).some((written) => samePlace(written, place) && written.version === latest.version)) throw notOurs();

      save({ ...held, unfinished: { ...place, version: latest.version + 1 } });
      const whenRefused = ({ changed }) => {
        save(held);
        return changed ? notOurs() : cannotWrite();
      };
      const { key } = KINDS[kind];
      const version = await ask(names, whenRefused, () => client.writeVersion({ ...place, version: latest.version, data: { [key]: entry.value } }));
      await withdraw(held, names, place);
      return { ...place, key, version };
    },

    /** Deletes the version that Kiroshi wrote, when it is still the latest. A secret that an owner named or someone replaced stays. */
    remove: (kind, name, record) => withdraw(record, [KINDS[kind].called(name)]),
  };
}
