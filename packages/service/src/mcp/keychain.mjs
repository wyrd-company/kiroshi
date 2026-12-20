// Keychain credential storage for the local Codex stdio MCP adapter.
//
// Keeps adapter registration credentials (`kadapter_`) and approved thread-session credentials
// (`kthread_`) out of environment variables, command lines (`argv`), logs and model arguments.
// Supports macOS Keychain (`security -i` over stdin so secrets never appear in `argv`), Linux
// Secret Service (`secret-tool` over stdin), a strict mode-0600 private file fallback for headless
// hosts, and an in-memory store for isolated tests.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SERVICE_NAME = "kiroshi-codex-adapter";

/** Escapes one token for macOS `security -i` stdin command mode (rejecting control line breaks). */
function quoteSecurityArg(value) {
  const text = String(value);
  if (/[\r\n\0]/u.test(text)) {
    throw new Error("Keychain values and identifiers must not contain newline or NUL characters.");
  }
  return `"${text.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

/** In-memory keychain store for isolated tests. */
export function createMemoryKeychain() {
  const map = new Map();
  return {
    kind: "memory",
    async get(account) {
      return map.has(account) ? map.get(account) : null;
    },
    async set(account, value) {
      map.set(account, String(value));
    },
    async delete(account) {
      return map.delete(account);
    },
  };
}

/** Private mode-0600 JSON file keychain store (owner-read/write only, atomic writes). */
export function createFileKeychain(filePath) {
  const target = resolve(filePath);
  const load = () => {
    if (!existsSync(target)) return {};
    const mode = statSync(target).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(`Keychain file ${target} has unsafe permissions (${mode.toString(8)}); expected 600.`);
    }
    return JSON.parse(readFileSync(target, "utf8"));
  };
  const save = (data) => {
    const dir = dirname(target);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  };
  return {
    kind: "file",
    path: target,
    async get(account) {
      const data = load();
      return typeof data[account] === "string" ? data[account] : null;
    },
    async set(account, value) {
      const data = load();
      data[account] = String(value);
      save(data);
    },
    async delete(account) {
      const data = load();
      if (!Object.hasOwn(data, account)) return false;
      delete data[account];
      save(data);
      return true;
    },
  };
}

/**
 * OS keychain store (`security -i` via stdin on macOS, `secret-tool` via stdin on Linux) with
 * optional strict mode-0600 private file fallback for headless hosts without a D-Bus keyring.
 * Secrets are NEVER placed in process `argv`.
 */
export function createOsKeychain({ service = SERVICE_NAME, fallbackFile = null, platform = process.platform, exec = spawnSync } = {}) {
  const fallback = fallbackFile ? createFileKeychain(fallbackFile) : null;
  const run = (cmd, args, input) => {
    try {
      const res = exec(cmd, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
      return res ?? { status: -1, stdout: "", stderr: "" };
    } catch (error) {
      return { status: -1, stdout: "", stderr: "", error };
    }
  };

  const binaryPresent = (res) => {
    if (!res) return false;
    if (res.error && (res.error.code === "ENOENT" || res.error.code === "EACCES")) return false;
    return res.status !== null && res.status !== undefined && res.status !== -1;
  };

  // Detect `security` on macOS via `-h` and GNOME `secret-tool` on Linux via a supported `lookup`
  // probe (GNOME `secret-tool` does not support `--version` and exits 2 on unknown subcommands;
  // `lookup` exits 0 when found or 1 when absent, and only ENOENT/-1 means the binary is missing).
  const canUseMac = platform === "darwin" && binaryPresent(run("security", ["-h"]));
  const canUseLinux =
    platform === "linux" &&
    binaryPresent(run("secret-tool", ["lookup", "service", `${service}.probe`, "account", "__probe__"]));

  if (!canUseMac && !canUseLinux) {
    if (fallback) return fallback;
    throw new Error("No OS keychain tool (`security` or `secret-tool`) is available and no fallbackFile was configured.");
  }

  return {
    kind: canUseMac ? "macos-keychain" : "linux-secret-service",
    async get(account) {
      if (canUseMac) {
        const res = run("security", ["find-generic-password", "-s", service, "-a", account, "-w"]);
        if (res.status === 0) return String(res.stdout ?? "").replace(/\r?\n$/u, "");
        return fallback ? fallback.get(account) : null;
      }
      const res = run("secret-tool", ["lookup", "service", service, "account", account]);
      if (res.status === 0 && String(res.stdout ?? "").length > 0) return String(res.stdout).replace(/\r?\n$/u, "");
      return fallback ? fallback.get(account) : null;
    },
    async set(account, value) {
      const secret = String(value);
      if (canUseMac) {
        // Use `security -i` interactive batch mode so the secret travels over stdin, NEVER in argv.
        const cmdLine = `add-generic-password -U -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(account)} -w ${quoteSecurityArg(secret)}\n`;
        const res = run("security", ["-i"], cmdLine);
        if (res.status === 0) return;
      } else if (canUseLinux) {
        const res = run("secret-tool", ["store", "--label", `${service}:${account}`, "service", service, "account", account], secret);
        if (res.status === 0) return;
      }
      if (fallback) return fallback.set(account, secret);
      // Never echo the secret into diagnostic messages.
      throw new Error("Failed to store credential in OS keychain.");
    },
    async delete(account) {
      if (canUseMac) {
        const res = run("security", ["delete-generic-password", "-s", service, "-a", account]);
        if (res.status === 0) return true;
      } else if (canUseLinux) {
        const res = run("secret-tool", ["clear", "service", service, "account", account]);
        if (res.status === 0) return true;
      }
      return fallback ? fallback.delete(account) : false;
    },
  };
}
