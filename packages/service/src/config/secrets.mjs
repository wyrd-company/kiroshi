// Unified runtime secret resolution for Kiroshi's shared secret-source contract
// (`file`, `vault`, `command`, `value`, and one-shot CLI `stdin`).
//
// Neither `config validate` nor `config show` ever invokes this module; secrets are fetched only
// when a service or Agent actually needs them, and long-lived services use `createSecretProvider`
// so credential rotation (Vault lease expiry or auth rejection) requires no restart.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

import { checkPrivate } from "../extensions/store.mjs";
import { parseDurationMs } from "./schema.mjs";
import { createVaultClient } from "./vault.mjs";

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const MAX_HELPER_STDOUT_BYTES = 1024 * 1024;

function trimTrailingNewline(text) {
  return text.replace(/\r?\n$/u, "");
}

async function defaultReadStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function runCredentialHelper({ command, cwd, timeoutMs }) {
  const [executable, ...args] = command;
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        cwd,
        timeout: timeoutMs,
        shell: false,
        maxBuffer: MAX_HELPER_STDOUT_BYTES,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error) {
          if (error.killed || error.code === "ETIMEDOUT") {
            reject(new Error(`Credential helper "${executable}" timed out after ${timeoutMs}ms.`));
            return;
          }
          const reason = typeof error.code === "number" ? `exit code ${error.code}` : (error.code ?? "execution error");
          // Never include stdout or stderr verbatim in case the helper echoed sensitive data.
          reject(new Error(`Credential helper "${executable}" failed (${reason}).`));
          return;
        }
        const secret = typeof stdout === "string" ? stdout.trim() : "";
        if (!secret) {
          reject(new Error(`Credential helper "${executable}" produced empty output.`));
          return;
        }
        resolve(secret);
      },
    );
  });
}

/**
 * Resolves a normalized secret-source descriptor once and returns `{ value, expiresAt }`.
 * Never echoes any secret value in thrown errors.
 */
export async function resolveSecretSource(
  source,
  {
    name = "secret",
    readStdin = defaultReadStdin,
    clock = Date.now,
    vaultClientFactory = createVaultClient,
  } = {},
) {
  if (!source) return null;

  switch (source.kind) {
    case "value": {
      if (typeof source.value !== "string" || source.value.length === 0) {
        throw new Error(`${name} direct value is empty.`);
      }
      return { value: source.value, expiresAt: null };
    }
    case "stdin": {
      const raw = await readStdin();
      const value = trimTrailingNewline(raw);
      if (!value) {
        throw new Error(`${name} read from standard input is empty.`);
      }
      return { value, expiresAt: null };
    }
    case "file": {
      checkPrivate(source.file);
      const raw = readFileSync(source.file, "utf8");
      const value = trimTrailingNewline(raw);
      if (!value) {
        throw new Error(`${source.file} is empty.`);
      }
      return { value, expiresAt: null };
    }
    case "command": {
      const timeoutMs = source.timeoutMs ?? (source.timeout ? parseDurationMs(source.timeout) : null) ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const value = await runCredentialHelper({
        command: source.command,
        cwd: source.cwd ?? process.cwd(),
        timeoutMs,
      });
      return { value, expiresAt: null };
    }
    case "vault": {
      const client = vaultClientFactory(source.vault);
      const result = await client.readSecret({
        mount: source.vault.mount,
        kvVersion: source.vault.kvVersion,
        path: source.vault.path,
        key: source.vault.key,
      });
      const expiresAt =
        result.leaseDurationSeconds > 0 ? clock() + result.leaseDurationSeconds * 1000 : null;
      return { value: result.value, expiresAt };
    }
    default:
      throw new Error(`Unsupported secret source kind for ${name}: ${JSON.stringify(source.kind)}.`);
  }
}

/**
 * Creates a renewable secret provider for long-lived services (such as OIDC confidential clients).
 * Caches the resolved secret until its Vault lease expires (or until `forceRefresh: true` is
 * requested after an authentication failure).
 */
export function createSecretProvider(source, options = {}) {
  const clock = options.clock ?? Date.now;
  let cached = null;
  let inflight = null;

  return {
    source,
    /** Returns the current secret value, refreshing when expired or when `forceRefresh` is true. */
    async get({ forceRefresh = false } = {}) {
      if (!source) return undefined;
      if (source.kind === "stdin" && cached) {
        // Stdin can only be consumed once per process invocation.
        return cached.value;
      }
      const now = clock();
      if (!forceRefresh && cached && (cached.expiresAt === null || cached.expiresAt > now)) {
        return cached.value;
      }
      if (!inflight) {
        inflight = resolveSecretSource(source, options)
          .then((resolved) => {
            cached = resolved;
            return resolved.value;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    },
    /** Clears any cached value so the next `get()` re-fetches from the underlying source. */
    invalidate() {
      if (source?.kind !== "stdin") cached = null;
    },
  };
}
