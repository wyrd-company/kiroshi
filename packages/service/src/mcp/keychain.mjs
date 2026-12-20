// Keychain credential storage for the local Codex stdio MCP adapter.
//
// Keeps adapter registration credentials (`kadapter_`) and approved thread-session credentials
// (`kthread_`) out of environment variables, command lines, logs and model arguments. Supports
// macOS Keychain (`security`), Linux Secret Service (`secret-tool`), a strict mode-0600 private
// file fallback for headless hosts, and an in-memory store for isolated tests.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SERVICE_NAME = "kiroshi-codex-adapter";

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
 * OS keychain store (`security` on macOS, `secret-tool` on Linux) with optional strict mode-0600
 * private file fallback for headless hosts without a D-Bus keyring.
 */
export function createOsKeychain({ service = SERVICE_NAME, fallbackFile = null, platform = process.platform, exec = spawnSync } = {}) {
  const fallback = fallbackFile ? createFileKeychain(fallbackFile) : null;
  const run = (cmd, args, input) => {
    try {
      return exec(cmd, args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      return { status: -1, stdout: "", stderr: "" };
    }
  };

  const canUseMac = platform === "darwin" && run("security", ["-h"]).status !== -1;
  const canUseLinux = platform === "linux" && run("secret-tool", ["--version"]).status === 0;

  if (!canUseMac && !canUseLinux) {
    if (fallback) return fallback;
    throw new Error("No OS keychain tool (`security` or `secret-tool`) is available and no fallbackFile was configured.");
  }

  return {
    kind: canUseMac ? "macos-keychain" : "linux-secret-service",
    async get(account) {
      if (canUseMac) {
        const res = run("security", ["find-generic-password", "-s", service, "-a", account, "-w"]);
        if (res.status === 0) return res.stdout.replace(/\r?\n$/u, "");
        return fallback ? fallback.get(account) : null;
      }
      const res = run("secret-tool", ["lookup", "service", service, "account", account]);
      if (res.status === 0 && res.stdout.length > 0) return res.stdout.replace(/\r?\n$/u, "");
      return fallback ? fallback.get(account) : null;
    },
    async set(account, value) {
      if (canUseMac) {
        const res = run("security", ["add-generic-password", "-U", "-s", service, "-a", account, "-w", String(value)]);
        if (res.status === 0) return;
      } else if (canUseLinux) {
        const res = run("secret-tool", ["store", "--label", `${service}:${account}`, "service", service, "account", account], String(value));
        if (res.status === 0) return;
      }
      if (fallback) return fallback.set(account, value);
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
