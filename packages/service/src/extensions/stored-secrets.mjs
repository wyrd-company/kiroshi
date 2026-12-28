// The secrets that service owners enter while the Controller runs: the token of a GitHub organization
// and the credential of a connection. They are kept in OpenBao or Vault when the Controller has a
// top-level `vault` connection, and in its own store otherwise.
//
// A record says how one secret is kept. Whatever uses the secret saves the record in its own private
// file, beside what belongs to it, such as the address a credential is for:
// - `{ value }`: the Controller keeps the secret itself.
// - `{ server, namespace, mount, path, key }`: an owner named a secret that OpenBao holds.
// - the same with a `version` and a `writeId`: Kiroshi wrote it. A version's number alone proves
//   nothing, because OpenBao counts from 1 again once somebody deletes the metadata.
// - `unused`, beside these or alone: other versions that Kiroshi wrote or was about to write, which
//   nothing uses. OpenBao may hold them, so they are deleted when that is possible.
import { randomUUID } from "node:crypto";

import { createVaultClient, VaultRefusedError } from "../config/index.mjs";

/** For each kind of secret, the key it has in OpenBao and what an error calls the thing it is for. */
const KINDS = {
  connections: { key: "credential", called: (name) => name },
  github: { key: "token", called: (name) => `github:${name}` },
};

/** The key of the random ID that Kiroshi writes beside a secret, which tells its own versions from everybody else's. */
const WRITE_ID = "kiroshi-write";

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
const writtenFor = (record) => [record, ...(record?.unused ?? [])].filter((at) => at?.writeId !== undefined);
const withUnused = ({ unused: _, ...record }, unused) => ({ ...record, ...(unused.length > 0 && { unused: unused.map(({ key: _key, unused: _unused, ...written }) => written) }) });
/** Whether what OpenBao holds is what Kiroshi wrote then. */
const isWrite = (written, { version, data }) => data !== null && version === written.version && data[WRITE_ID] === written.writeId;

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
    const { mount, path, key, unused = [] } = record;
    const readVersion = (version) => ask(names, () => unreadable(`Kiroshi can read no secret at \`${mount}/${path}\` with the key \`${key}\`.`), () => client.readSecret({ mount, path, key, version }));
    const latest = await readVersion();
    if (!unused.some((written) => samePlace(written, record) && isWrite(written, latest))) return latest.value;
    // The last change stopped before its record was saved. Its secret may be for another address than the
    // one saved beside this record, which goes with the version before.
    const before = await readVersion(record.version);
    if (before.data[WRITE_ID] !== record.writeId) throw unreadable("The last change of this secret did not finish. Enter it again.");
    return before.value;
  }

  /** Deletes what Kiroshi wrote where it is still the latest version. False says that it is in an OpenBao this Controller is not connected to. */
  async function withdraw(written, names) {
    const { server, mount, path } = written;
    if (!home || !sameServer(written, home)) {
      log("stored-secret-left", { names, server, mount, path });
      return false;
    }
    await ask(names, () => refused("secret_refused", names, `OpenBao does not let Kiroshi delete the secret at \`${mount}/${path}\`. Delete it there, then try again.`), async () => {
      if (isWrite(written, await client.readVersion(written))) await client.deleteVersion(written);
    });
    return true;
  }

  /** Where a secret is that an owner named instead of entering it. */
  function placeOf(entry, names) {
    if (!vault) throw refused("secret_unreadable", names, "This Controller is not connected to OpenBao. Enter the secret itself.");
    return { ...home, mount: tidy(entry.mount ?? vault.mount), path: tidy(entry.path), key: entry.key };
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

    /** What an owner entered or named, a `SecretEntry`, for a caller that tries it before keeping it. */
    async entered(kind, name, entry) {
      const names = [KINDS[kind].called(name)];
      return entry.value ?? open(placeOf(entry, names), names);
    },

    /**
     * Keeps what an owner entered, a `SecretEntry`, and resolves to the new record. Until the caller has
     * saved it, `held` counts and its secret stays; `retire` deletes that one afterwards. `save` has to
     * save the record it is given at once: the Controller can stop between OpenBao's write and its own,
     * and then knows what it left there.
     */
    async keep(kind, name, entry, held, save) {
      const names = [KINDS[kind].called(name)];
      if (entry.value === undefined) {
        const named = placeOf(entry, names);
        await open(named, names);
        return withUnused(named, writtenFor(held).filter((written) => !samePlace(written, named)));
      }
      if (!vault) return withUnused({ value: entry.value }, writtenFor(held));

      const place = { ...home, mount: tidy(vault.mount), path: pathOf(kind, name) };
      const where = `\`${place.mount}/${place.path}\``;
      const cannotWrite = () => refused("secret_refused", names, `Kiroshi may only read ${where} in OpenBao. Save the secret there yourself, or anywhere else Kiroshi can read, and enter its path and key.`);
      const notOurs = () => refused("secret_changed", names, `OpenBao holds a secret at ${where} that Kiroshi did not write, so it stays. Change it there, or enter its path and key to use it.`);
      const latest = await ask(names, cannotWrite, async () => {
        if (!(await client.keepsVersions(place.mount))) throw refused("secret_refused", names, `Kiroshi writes secrets only to KV version 2, and \`${place.mount}\` is version 1. Save the secret in OpenBao yourself, and enter its path and key.`);
        return client.readVersion(place);
      });
      if (latest.data !== null && !writtenFor(held).some((written) => samePlace(written, place) && isWrite(written, latest))) throw notOurs();

      const next = { ...place, version: latest.version + 1, writeId: randomUUID() };
      save(withUnused(held ?? {}, [...(held?.unused ?? []), next]));
      const whenRefused = ({ changed }) => {
        save(held);
        return changed ? notOurs() : cannotWrite();
      };
      const { key } = KINDS[kind];
      await ask(names, whenRefused, () => client.writeVersion({ ...place, version: latest.version, data: { [key]: entry.value, [WRITE_ID]: next.writeId } }));
      return withUnused({ ...next, key }, writtenFor(held).filter((written) => !samePlace(written, place)));
    },

    /** Deletes what a saved record no longer uses, and resolves to the record with what could not be deleted. */
    async retire(kind, name, record) {
      const left = [];
      for (const written of record.unused ?? []) {
        // Without the latest version at its own place, the record's secret could not be read either.
        if (samePlace(written, record) || !(await withdraw(written, [KINDS[kind].called(name)]).catch(() => false))) left.push(written);
      }
      return withUnused(record, left);
    },

    /**
     * Deletes what Kiroshi wrote for a record. A secret that an owner named or someone replaced stays. What
     * is in use goes last, so that one OpenBao refuses to delete before it leaves the record usable.
     */
    async remove(kind, name, record) {
      const written = writtenFor(record);
      const inPlace = written.filter((at) => samePlace(at, record));
      for (const at of [...written.filter((other) => !inPlace.includes(other)), ...inPlace]) await withdraw(at, [KINDS[kind].called(name)]);
    },
  };
}
