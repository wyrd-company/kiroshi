import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertSchemaRegistryValid,
  ConfigValidationError,
  deriveConfigRegistry,
  formatConfigShowJson,
  formatConfigShowYaml,
  loadConfigurationSchema,
  loadLayeredConfig,
  parseYaml,
  REDACTED,
  validateDraft202012,
} from "../src/config/index.mjs";
import { ConfigurationError, resolveConfiguration, validateEffectiveConfiguration } from "../src/main.mjs";
import { extractConfigArgsFromCmdline, runHealthcheck } from "../../../packaging/container/healthcheck.mjs";
import { isolatedCliEnv } from "./support/cli-env.mjs";

const BIN = fileURLToPath(new URL("../bin/kiroshi-service.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-app-config-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const cliEnv = isolatedCliEnv(scratch);
const runCli = (args, { env = {}, cwd = scratch } = {}) =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...cliEnv, HOME: join(scratch, "empty-home"), ...env },
  });

test("schema registry has unique env vars, aliases, and CLI flags, no reserved collisions, and no literal secret CLI flags", () => {
  const reg = assertSchemaRegistryValid();
  assert.ok(reg.fields.length > 30);
  for (const field of reg.fields) {
    if (field.isSecretValue) {
      assert.equal(field.cliFlag, null, `${field.path} must not have a CLI flag`);
      assert.equal(field.negatedCliFlag, null);
    }
  }
  assert.equal(reg.byCliFlag.has("--oidc-client-secret"), false);
  assert.equal(reg.byCliFlag.has("--oidc-client-secret-value"), false);
  assert.equal(reg.byCliFlag.has("--agent-enroll-code"), false);
  assert.equal(reg.byCliFlag.has("--agent-enroll-code-file"), false);
  assert.equal(reg.byCliFlag.has("--agent-enroll-code-value"), false);
  assert.equal(reg.byCliFlag.has("--vault-auth-token"), false);
  assert.equal(reg.byCliFlag.has("--vault-auth-secret-id"), false);
  assert.equal(reg.byStdinFlag.has("--oidc-client-secret-stdin"), true);
  assert.equal(reg.byStdinFlag.has("--agent-enroll-code-stdin"), false);
});

test("default file discovery loads system then XDG/HOME user files, skips absent files, and explicit --config / KIROSHI_CONFIG replaces discovery", () => {
  const root = join(scratch, "discovery");
  const sysPath = join(root, "etc", "kiroshi", "config.yml");
  const xdgDir = join(root, "xdg");
  const xdgFile = join(xdgDir, "kiroshi", "config.yml");
  const homeDir = join(root, "home");
  const homeFile = join(homeDir, ".config", "kiroshi", "config.yml");
  const explicitFile = join(root, "explicit.yml");

  mkdirSync(join(root, "etc", "kiroshi"), { recursive: true });
  mkdirSync(join(xdgDir, "kiroshi"), { recursive: true });
  mkdirSync(join(homeDir, ".config", "kiroshi"), { recursive: true });

  writeFileSync(sysPath, "state: /var/lib/sys\norigin: http://127.0.0.1:4001\nlisten: 127.0.0.1:4001\n");
  writeFileSync(xdgFile, "origin: http://127.0.0.1:4002\n");
  writeFileSync(homeFile, "origin: http://127.0.0.1:4003\n");
  writeFileSync(explicitFile, "state: /var/lib/explicit\norigin: http://127.0.0.1:4004\n");

  // Absent optional files under default discovery are skipped cleanly.
  const nonePresent = loadLayeredConfig({
    env: {},
    homeDir: join(root, "no-such-home"),
    systemConfigPath: join(root, "no-such-etc", "config.yml"),
  });
  assert.equal(nonePresent.config.origin, "http://127.0.0.1:3780");
  assert.equal(nonePresent.provenance.get("origin"), "default");

  // System + absolute XDG_CONFIG_HOME user file: user overrides system, system values retained.
  const xdgLoaded = loadLayeredConfig({
    env: { XDG_CONFIG_HOME: xdgDir },
    homeDir,
    systemConfigPath: sysPath,
  });
  assert.equal(xdgLoaded.config.state, "/var/lib/sys");
  assert.equal(xdgLoaded.config.origin, "http://127.0.0.1:4002");
  assert.equal(xdgLoaded.config.listen, "127.0.0.1:4001");
  assert.equal(xdgLoaded.provenance.get("state"), `system-file (${sysPath})`);
  assert.equal(xdgLoaded.provenance.get("origin"), `user-file (${xdgFile})`);

  // Relative or empty XDG_CONFIG_HOME falls back to ~/.config/kiroshi/config.yml.
  for (const badXdg of ["", "relative/xdg"]) {
    const fallback = loadLayeredConfig({
      env: { XDG_CONFIG_HOME: badXdg },
      homeDir,
      systemConfigPath: sysPath,
    });
    assert.equal(fallback.config.origin, "http://127.0.0.1:4003");
    assert.equal(fallback.provenance.get("origin"), `user-file (${homeFile})`);
  }

  // Explicit --config replaces both system and user discovery (listen from system file is NOT inherited).
  const viaCli = loadLayeredConfig({
    cliOptions: { config: explicitFile },
    env: { XDG_CONFIG_HOME: xdgDir },
    homeDir,
    systemConfigPath: sysPath,
  });
  assert.equal(viaCli.config.state, "/var/lib/explicit");
  assert.equal(viaCli.config.origin, "http://127.0.0.1:4004");
  assert.equal(viaCli.config.listen, undefined);

  // Explicit KIROSHI_CONFIG works too, and --config wins over KIROSHI_CONFIG.
  const viaEnv = loadLayeredConfig({
    env: { KIROSHI_CONFIG: explicitFile, XDG_CONFIG_HOME: xdgDir },
    homeDir,
    systemConfigPath: sysPath,
  });
  assert.equal(viaEnv.config.state, "/var/lib/explicit");

  // Missing explicit file fails immediately.
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: join(root, "missing.yml") }, env: {} }),
    (err) => err instanceof ConfigValidationError && /cannot read configuration file/u.test(err.message),
  );
  assert.throws(
    () => loadLayeredConfig({ env: { KIROSHI_CONFIG: "" } }),
    (err) => err instanceof ConfigValidationError && /must not be empty/u.test(err.message),
  );
});

test("safe relative path resolution expands only leading ~/ and resolves file paths vs CWD vs bare PATH commands", () => {
  const root = join(scratch, "paths");
  const cfgDir = join(root, "conf");
  const workDir = join(root, "work");
  const homeDir = join(root, "home");
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const cfgFile = join(cfgDir, "config.yml");
  writeFileSync(
    cfgFile,
    [
      "state: ./state-dir",
      "build: ~/builds/latest",
      "tls:",
      "  cert: ./certs/srv.pem",
      "  key: $HOME/unchanged.pem",
      "vault:",
      "  address: unix://./run/bao.sock",
      "  ca-cert: ~other/not-expanded.pem",
      "  auth:",
      "    mode: token",
      "    token-file: ./secrets/vault-token",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    command:",
      "      - ./bin/helper.sh",
      "      - get",
      "agent:",
      "  server: http://127.0.0.1:3773",
    ].join("\n"),
  );

  const bareCmdCfg = join(cfgDir, "bare-cmd.yml");
  writeFileSync(
    bareCmdCfg,
    [
      "state: ./state-dir",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    command:",
      "      - bare-helper-on-path",
      "      - token",
    ].join("\n"),
  );

  const loaded = loadLayeredConfig({
    cliOptions: { config: cfgFile },
    env: { KIROSHI_PLUGIN_BUNDLES: "./env-bundles" },
    cwd: workDir,
    homeDir,
  });
  const loadedBare = loadLayeredConfig({
    cliOptions: { config: bareCmdCfg },
    env: {},
    cwd: workDir,
    homeDir,
  });

  // Relative paths in file resolve against cfgDir (NOT workDir).
  assert.equal(loaded.config.state, join(cfgDir, "state-dir"));
  assert.equal(loaded.config.tls.cert, join(cfgDir, "certs", "srv.pem"));
  assert.equal(loaded.config.vault.address, `unix://${join(cfgDir, "run", "bao.sock")}`);
  assert.equal(loaded.config.vault.auth["token-file"], join(cfgDir, "secrets", "vault-token"));
  // Leading ~/ expands to homeDir.
  assert.equal(loaded.config.build, join(homeDir, "builds", "latest"));
  // No other tilde or shell expansion: $HOME and ~other are treated as literal relative segments.
  assert.equal(loaded.config.tls.key, join(cfgDir, "$HOME", "unchanged.pem"));
  assert.equal(loaded.config.vault["ca-cert"], join(cfgDir, "~other", "not-expanded.pem"));
  // command[0] with path separator resolves against cfgDir, and cwd is cfgDir.
  assert.equal(loaded.config.oidc["client-secret"].command[0], join(cfgDir, "bin", "helper.sh"));
  assert.equal(loaded.config.oidc["client-secret"].cwd, cfgDir);
  // Bare command[0] stays bare (resolved strictly via PATH at execution time).
  assert.equal(loadedBare.config.oidc["client-secret"].command[0], "bare-helper-on-path");
  assert.equal(loadedBare.config.oidc["client-secret"].cwd, cfgDir);
  // Relative path in env resolves against workDir (CWD).
  assert.equal(loaded.config["plugin-bundles"], join(workDir, "env-bundles"));
});

test("precedence ladder, explicit zero/false/empty-list overrides, cross-tool aliases, and ignored unrelated env vars", () => {
  const root = join(scratch, "precedence");
  const sysPath = join(root, "sys.yml");
  const userDir = join(root, "xdg", "kiroshi");
  const userPath = join(userDir, "config.yml");
  mkdirSync(userDir, { recursive: true });

  writeFileSync(
    sysPath,
    [
      "state: /sys/state",
      "origin: http://127.0.0.1:4101",
      "owners:",
      "  - sys-owner",
      "vault:",
      "  address: https://sys-vault.lan:8200",
      "  tls-skip-verify: true",
      "  auth:",
      "    mode: token",
      "    token: sys-token",
      "supervisor:",
      "  max-restarts: 9",
    ].join("\n"),
  );
  writeFileSync(
    userPath,
    [
      "origin: http://127.0.0.1:4102",
      "owners:",
      "  - user-owner",
    ].join("\n"),
  );

  // BAO_ADDR wins over VAULT_ADDR; BAO_TOKEN wins over VAULT_TOKEN; CLI overrides env;
  // explicit [] clears inherited owners; --no-vault-tls-skip-verify overrides true;
  // max-restarts 0 overrides 9; unrelated KIROSHI_SUPERVISED & KIROSHI_EXTRA are ignored.
  const loaded = loadLayeredConfig({
    cliOptions: {
      origin: "http://127.0.0.1:4104",
      owners: "[]",
      "no-vault-tls-skip-verify": true,
      "supervisor-max-restarts": "0",
    },
    env: {
      XDG_CONFIG_HOME: join(root, "xdg"),
      KIROSHI_ORIGIN: "http://127.0.0.1:4103",
      KIROSHI_SUPERVISED: "1",
      KIROSHI_UNRELATED_VAR: "ignored",
      VAULT_ADDR: "https://vault-addr.lan:8200",
      BAO_ADDR: "https://bao-addr.lan:8200",
      VAULT_TOKEN: "vault-tok",
      BAO_TOKEN: "bao-tok",
    },
    systemConfigPath: sysPath,
    homeDir: root,
  });

  assert.equal(loaded.config.state, "/sys/state");
  assert.equal(loaded.config.origin, "http://127.0.0.1:4104");
  assert.equal(loaded.provenance.get("origin"), "cli (--origin)");
  assert.deepEqual(loaded.config.owners, []);
  assert.equal(loaded.provenance.get("owners"), "cli (--owners)");
  assert.equal(loaded.config.vault.address, "https://bao-addr.lan:8200");
  assert.equal(loaded.provenance.get("vault.address"), "env (BAO_ADDR)");
  assert.equal(loaded.config.vault.auth.token, "bao-tok");
  assert.equal(loaded.provenance.get("vault.auth.token"), "env (BAO_TOKEN)");
  assert.equal(loaded.config.vault["tls-skip-verify"], false);
  assert.equal(loaded.provenance.get("vault.tls-skip-verify"), "cli (--no-vault-tls-skip-verify)");
  assert.equal(loaded.config.supervisor["max-restarts"], 0);

  // Derived KIROSHI_VAULT_ADDRESS wins over BAO_ADDR and VAULT_ADDR.
  const derivedWins = loadLayeredConfig({
    env: {
      KIROSHI_VAULT_ADDRESS: "https://derived.lan:8200",
      BAO_ADDR: "https://bao.lan:8200",
      VAULT_ADDR: "https://vault.lan:8200",
      KIROSHI_VAULT_AUTH_TOKEN: "derived-tok",
      BAO_TOKEN: "bao-tok",
      VAULT_TOKEN: "vault-tok",
    },
    skipDefaultDiscovery: true,
  });
  assert.equal(derivedWins.config.vault.address, "https://derived.lan:8200");
  assert.equal(derivedWins.provenance.get("vault.address"), "env (KIROSHI_VAULT_ADDRESS)");
  assert.equal(derivedWins.config.vault.auth.token, "derived-tok");
  assert.equal(derivedWins.provenance.get("vault.auth.token"), "env (KIROSHI_VAULT_AUTH_TOKEN)");
});

test("vault.write-path has a default, a file setting, a variable and a flag, and belongs to the top-level vault alone", () => {
  const root = join(scratch, "write-path");
  mkdirSync(root, { recursive: true });
  const config = join(root, "config.yml");
  writeFileSync(config, "vault:\n  write-path: from-file\n");
  const writePath = (cliOptions, env) => {
    const loaded = loadLayeredConfig({ cliOptions, env, skipDefaultDiscovery: true });
    return [loaded.config.vault["write-path"], loaded.provenance.get("vault.write-path")];
  };
  assert.deepEqual(writePath({}, {}), ["kiroshi", "default"]);
  assert.deepEqual(writePath({ config }, {}), ["from-file", `file (${config})`]);
  assert.deepEqual(writePath({ config }, { KIROSHI_VAULT_WRITE_PATH: "from/env" }), ["from/env", "env (KIROSHI_VAULT_WRITE_PATH)"]);
  assert.deepEqual(writePath({ config, "vault-write-path": "from-flag" }, { KIROSHI_VAULT_WRITE_PATH: "from/env" }), ["from-flag", "cli (--vault-write-path)"]);
  assert.match(formatConfigShowYaml(loadLayeredConfig({ cliOptions: { config }, env: {} })), /write-path: from-file/u);

  writeFileSync(config, "oidc:\n  client-secret:\n    vault: { path: apps/kiroshi, key: secret, write-path: nowhere }\n");
  assert.throws(() => loadLayeredConfig({ cliOptions: { config }, env: {} }), /oidc\.client-secret\.vault\.write-path .*unknown Vault configuration key/u);
});

test("secrets that owners enter go to the top-level vault only with a login for its own server", () => {
  const vaultOf = (options, env = {}) => resolveConfiguration({ state: "/tmp/s", ...options }, env).vault;
  const login = { KIROSHI_VAULT_AUTH_TOKEN: "made-up-token" };
  assert.equal(vaultOf({}), null);
  assert.equal(vaultOf({}, { BAO_ADDR: "https://bao.example" }), null, "an exported address alone sends nothing there");
  assert.equal(vaultOf({}, { BAO_TOKEN: "made-up-token" }), null);
  assert.equal(vaultOf({}, { BAO_ADDR: "https://bao.example", ...login }).address, "https://bao.example");
  assert.equal(vaultOf({ "vault-address": "https://other.example" }, { BAO_ADDR: "https://bao.example", ...login }), null, "the login belongs to another server");
  assert.equal(vaultOf({ "vault-address": "unix:///run/bao.sock", "vault-auth-mode": "none" })["write-path"], "kiroshi");
});

test("strict per-layer validation rejects unknown keys, duplicate YAML keys, partial secret fragments, and conflicting sources before merging", () => {
  const root = join(scratch, "strict");
  mkdirSync(root, { recursive: true });

  // Unknown key in lower file fails even when CLI sets valid fields.
  const badKeyFile = join(root, "bad-key.yml");
  writeFileSync(badKeyFile, "state: /tmp/s\nauth_token: oops\n");
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: badKeyFile, state: "/tmp/ok" }, env: {} }),
    (err) => err instanceof ConfigValidationError && /unknown configuration key "auth_token"/u.test(err.message),
  );

  // Duplicate key in YAML fails.
  const dupKeyFile = join(root, "dup-key.yml");
  writeFileSync(dupKeyFile, "state: /tmp/a\nstate: /tmp/b\n");
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: dupKeyFile }, env: {} }),
    (err) => err instanceof ConfigValidationError && /Invalid YAML syntax \(DUPLICATE_KEY/u.test(err.message),
  );

  // Conflicting secret sources in one YAML layer fail.
  const conflictFile = join(root, "conflict.yml");
  writeFileSync(
    conflictFile,
    [
      "state: /tmp/s",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    file: /run/secret",
      "    command: [\"helper\"]",
    ].join("\n"),
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: conflictFile }, env: {} }),
    (err) => err instanceof ConfigValidationError && /conflicting secret sources/u.test(err.message),
  );

  // Partial secret fragment in higher layer (only timeout or only vault key) fails instead of patching lower layer.
  const validLower = join(root, "valid-lower.yml");
  writeFileSync(
    validLower,
    [
      "state: /tmp/s",
      "vault:",
      "  address: https://vault.lan:8200",
      "  auth:",
      "    mode: token",
      "    token: tok",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      path: apps/kiroshi",
      "      key: secret",
    ].join("\n"),
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: validLower }, env: { KIROSHI_OIDC_CLIENT_SECRET_TIMEOUT: "5s" } }),
    (err) => err instanceof ConfigValidationError && /partial secret source/u.test(err.message),
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: validLower }, env: { KIROSHI_OIDC_CLIENT_SECRET_VAULT_KEY: "other" } }),
    (err) => err instanceof ConfigValidationError && /requires "path"/u.test(err.message),
  );

  // Conflicting --flag and --no-flag in CLI fail.
  assert.throws(
    () =>
      loadLayeredConfig({
        cliOptions: { "vault-tls-skip-verify": true, "no-vault-tls-skip-verify": true },
        env: {},
        skipDefaultDiscovery: true,
      }),
    (err) => err instanceof ConfigValidationError && /cannot pass both/u.test(err.message),
  );

  // Removed enrollment-code YAML setting and CLI flags fail validation immediately.
  const removedYaml = join(scratch, "removed-enroll-code.yml");
  writeFileSync(removedYaml, "role: agent\nagent:\n  controller: https://kiroshi.lan\n  server: http://127.0.0.1:3773\n  enroll-code:\n    file: /tmp/old.code\n");
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: removedYaml }, env: {} }),
    (err) => err instanceof ConfigValidationError && /unknown configuration key "enroll-code"/u.test(err.message),
  );
  assert.equal(runCli(["config", "validate", "--agent-enroll-code-file", "/tmp/old.code"]).status, 2);
  assert.equal(runCli(["config", "validate", "--agent-enroll-code-stdin"]).status, 2);

  // Empty unix:// address fails validation.
  assert.throws(
    () => loadLayeredConfig({ env: { BAO_ADDR: "unix://" }, skipDefaultDiscovery: true }),
    (err) => err instanceof ConfigValidationError && /non-empty socket path/u.test(err.message),
  );
});

test("whole-unit replacement and server-bound Vault auth inheritance across layers, URLs, and Unix sockets", () => {
  const root = join(scratch, "vault-binding");
  mkdirSync(root, { recursive: true });

  // 1. Exporting VAULT_TOKEN without a server stays unbound and never breaks non-Vault configs.
  const nonVault = loadLayeredConfig({
    cliOptions: { state: "/tmp/s" },
    env: { VAULT_TOKEN: "ambient-orphan-token" },
    skipDefaultDiscovery: true,
  });
  assert.equal(nonVault.vaultMeta.topAuthBoundServer, null);

  // 2. Same unbound VAULT_TOKEN fails effective validation when a per-secret Vault block tries to inherit it.
  const needsAuth = join(root, "needs-auth.yml");
  writeFileSync(
    needsAuth,
    [
      "state: /tmp/s",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      address: https://vault.lan",
      "      path: apps/kiroshi",
      "      key: client-secret",
    ].join("\n"),
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: needsAuth }, env: { VAULT_TOKEN: "ambient-orphan-token" } }),
    (err) => err instanceof ConfigValidationError && /declared with no server in effect/u.test(err.message),
  );

  // 3. Normalized URL matching: HTTPS://VAULT.LAN:443/ matches https://vault.lan and inherits top-level auth whole.
  const normalizedMatch = join(root, "norm-match.yml");
  writeFileSync(
    normalizedMatch,
    [
      "state: /tmp/s",
      "vault:",
      "  address: HTTPS://VAULT.LAN:443/",
      "  mount: kv",
      "  auth:",
      "    mode: token",
      "    token: shared-token",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      address: https://vault.lan",
      "      path: apps/kiroshi",
      "      key: client-secret",
    ].join("\n"),
  );
  const matched = loadLayeredConfig({ cliOptions: { config: normalizedMatch }, env: {} });
  assert.equal(matched.config.oidc["client-secret"].vault.mount, "kv");
  assert.equal(matched.config.oidc["client-secret"].vault.auth.token, "shared-token");

  // 4. Changing top-level vault.address in a higher layer drops lower-layer auth bound to the old server
  //    when the per-secret block inherits top-level vault.address!
  const inheritAddr = join(root, "inherit-addr.yml");
  writeFileSync(
    inheritAddr,
    [
      "state: /tmp/s",
      "vault:",
      "  address: https://vault.lan",
      "  auth:",
      "    mode: token",
      "    token: shared-token",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      path: apps/kiroshi",
      "      key: client-secret",
    ].join("\n"),
  );
  assert.throws(
    () =>
      loadLayeredConfig({
        cliOptions: { config: inheritAddr, "vault-address": "https://other-vault.lan" },
        env: {},
      }),
    (err) => err instanceof ConfigValidationError && /is bound to https:\/\/vault\.lan:443 and cannot be used/u.test(err.message),
  );
  // And a per-secret block pointing to a different server than top-level vault drops top-level auth.
  assert.throws(
    () =>
      loadLayeredConfig({
        cliOptions: {
          config: inheritAddr,
          "oidc-client-secret-vault-address": "https://other-vault.lan",
          "oidc-client-secret-vault-path": "apps/kiroshi",
          "oidc-client-secret-vault-key": "client-secret",
        },
        env: {},
      }),
    (err) => err instanceof ConfigValidationError && /is bound to https:\/\/vault\.lan:443 and cannot be used/u.test(err.message),
  );

  // 5. Switching vault.auth mode in a higher layer replaces auth as a whole unit (no leftover token fields).
  const switched = loadLayeredConfig({
    cliOptions: {
      config: normalizedMatch,
      "vault-auth-mode": "approle",
      "vault-auth-role-id": "role-1",
      "vault-auth-secret-id-file": join(root, "secret-id"),
    },
    env: {},
  });
  assert.deepEqual(switched.config.oidc["client-secret"].vault.auth, {
    mode: "approle",
    "role-id": "role-1",
    "secret-id-file": join(root, "secret-id"),
  });
  assert.equal("token" in switched.config.oidc["client-secret"].vault.auth, false);

  // 6. Symlinked Unix socket paths do NOT compare equal (canonical socket identity is lexical without following symlinks).
  const realSock = join(root, "real.sock");
  const linkSock = join(root, "link.sock");
  writeFileSync(realSock, "");
  symlinkSync(realSock, linkSock);
  const symlinkMismatch = join(root, "symlink-mismatch.yml");
  writeFileSync(
    symlinkMismatch,
    [
      "state: /tmp/s",
      "vault:",
      `  address: unix://${realSock}`,
      "  auth:",
      "    mode: none",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      `      address: unix://${linkSock}`,
      "      path: apps/kiroshi",
      "      key: client-secret",
    ].join("\n"),
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: symlinkMismatch }, env: {} }),
    (err) => err instanceof ConfigValidationError && /cannot be used for effective server/u.test(err.message),
  );

  // 7. TLS cert auth fails effective validation on a unix:// socket.
  const certOnUnix = join(root, "cert-unix.yml");
  writeFileSync(
    certOnUnix,
    [
      "state: /tmp/s",
      "vault:",
      `  address: unix://${realSock}`,
      "  auth:",
      "    mode: cert",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      path: apps/kiroshi",
      "      key: client-secret",
    ].join("\n"),
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: certOnUnix }, env: {} }),
    (err) => err instanceof ConfigValidationError && /invalid on a unix:\/\/ socket/u.test(err.message),
  );
});

test("kiroshi config validate and config show redact secrets and never execute helpers, read secret files, or contact Vault", async (t) => {
  const root = join(scratch, "inspect");
  mkdirSync(root, { recursive: true });

  // Stand up a local HTTP server that counts any requests (must remain 0!).
  let vaultHits = 0;
  const vaultProbe = createServer((_req, res) => {
    vaultHits += 1;
    res.writeHead(200).end("{}");
  });
  await new Promise((done) => vaultProbe.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => vaultProbe.close(() => done())));
  const vaultPort = vaultProbe.address().port;

  // Create a credential helper script that writes a marker file if executed (must NEVER run!).
  const markerFile = join(root, "helper-ran.marker");
  const helperPath = join(root, "helper.sh");
  writeFileSync(helperPath, `#!/usr/bin/env sh\ntouch ${JSON.stringify(markerFile)}\necho super-secret\n`, { mode: 0o755 });

  // Create an intentionally world-readable secret file (mode 0644) AND a nonexistent file;
  // neither should be read or stat-checked during `config validate` / `config show`.
  const badModeSecret = join(root, "world-readable.secret");
  writeFileSync(badModeSecret, "file-secret-value\n");
  chmodSync(badModeSecret, 0o644);

  // Config 1: inline value + inline Vault token.
  const cfg1 = join(root, "inspect-1.yml");
  writeFileSync(
    cfg1,
    [
      "role: combined",
      `state: ${join(root, "state")}`,
      "origin: http://127.0.0.1:3780",
      "vault:",
      `  address: http://127.0.0.1:${vaultPort}`,
      "  auth:",
      "    mode: token",
      "    token: inline-vault-token-MUST-NOT-APPEAR",
      "oidc:",
      "  issuer: https://idp.example.com/realms/team",
      "  client-id: kiroshi",
      "  client-secret:",
      "    value: inline-oidc-secret-MUST-NOT-APPEAR",
      "agent:",
      "  server: http://127.0.0.1:3773",
    ].join("\n"),
  );

  const val1 = runCli(["config", "validate", "--config", cfg1, "--json"]);
  assert.equal(val1.status, 0, val1.stderr);
  assert.equal(JSON.parse(val1.stdout).valid, true);

  const showJson = runCli(["config", "show", "-c", cfg1, "--json"]);
  assert.equal(showJson.status, 0, showJson.stderr);
  assert.equal(showJson.stdout.includes("inline-vault-token-MUST-NOT-APPEAR"), false);
  assert.equal(showJson.stdout.includes("inline-oidc-secret-MUST-NOT-APPEAR"), false);
  const parsedShow = JSON.parse(showJson.stdout);
  assert.equal(parsedShow.config.oidc["client-secret"].value, REDACTED);
  assert.equal(parsedShow.config.vault.auth.token, REDACTED);
  assert.equal(parsedShow.provenance["oidc.client-secret"], `file (${cfg1})`);

  const showYaml = runCli(["config", "show", "--config", cfg1]);
  assert.equal(showYaml.status, 0, showYaml.stderr);
  assert.equal(showYaml.stdout.includes("inline-vault-token-MUST-NOT-APPEAR"), false);
  assert.equal(showYaml.stdout.includes("inline-oidc-secret-MUST-NOT-APPEAR"), false);
  assert.match(showYaml.stdout, /<redacted>/u);

  // Config 2: Vault secret source + command helper + file secret source (world-readable) -> still zero I/O on validate/show.
  const cfg2 = join(root, "inspect-2.yml");
  writeFileSync(
    cfg2,
    [
      "role: combined",
      `state: ${join(root, "state")}`,
      "origin: http://127.0.0.1:3780",
      "vault:",
      `  address: http://127.0.0.1:${vaultPort}`,
      "  auth:",
      "    mode: approle",
      "    role-id: role-123",
      "    secret-id: inline-approle-secret-MUST-NOT-APPEAR",
      "oidc:",
      "  issuer: https://idp.example.com/realms/team",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      path: apps/kiroshi",
      "      key: secret",
      "agent:",
      "  server: http://127.0.0.1:3773",
    ].join("\n"),
  );
  const val2 = runCli(["config", "validate", "--config", cfg2]);
  assert.equal(val2.status, 0, val2.stderr);
  const show2 = runCli(["config", "show", "--config", cfg2, "--json"]);
  assert.equal(show2.status, 0, show2.stderr);
  assert.equal(show2.stdout.includes("inline-approle-secret-MUST-NOT-APPEAR"), false);
  const parsed2 = JSON.parse(show2.stdout);
  assert.equal(parsed2.config.vault.auth["secret-id"], REDACTED);
  assert.equal(parsed2.config.oidc["client-secret"].vault.auth["secret-id"], REDACTED);

  // Config 3: command helper and world-readable file secret source -> still zero I/O on validate/show.
  const cfg3 = join(root, "inspect-3.yml");
  writeFileSync(
    cfg3,
    [
      "role: controller",
      `state: ${join(root, "state")}`,
      "origin: http://127.0.0.1:3780",
      "oidc:",
      "  issuer: https://idp.example.com/realms/team",
      "  client-id: kiroshi",
      "  client-secret:",
      "    command:",
      `      - ${helperPath}`,
      "      - get",
      "    timeout: 5s",
    ].join("\n"),
  );
  assert.equal(runCli(["config", "validate", "--config", cfg3]).status, 0);
  const cfg4 = join(root, "inspect-4.yml");
  writeFileSync(
    cfg4,
    [
      "role: controller",
      `state: ${join(root, "state")}`,
      "origin: http://127.0.0.1:3780",
      "oidc:",
      "  issuer: https://idp.example.com/realms/team",
      "  client-id: kiroshi",
      "  client-secret:",
      `    file: ${badModeSecret}`,
    ].join("\n"),
  );
  assert.equal(runCli(["config", "validate", "--config", cfg4]).status, 0);

  assert.equal(existsSync(markerFile), false, "config validate/show must never execute credential helpers");
  assert.equal(vaultHits, 0, "config validate/show must never contact OpenBao/Vault");

  // Invalid config exits 2 and reports field path + source layer.
  const badCfg = join(root, "invalid.yml");
  writeFileSync(badCfg, "role: controller\nstate: /tmp/s\norigin: https://public.example.com\n");
  const badRes = runCli(["config", "validate", "--config", badCfg, "--json"]);
  assert.equal(badRes.status, 2);
  const badJson = JSON.parse(badRes.stdout);
  assert.equal(badJson.valid, false);
  assert.equal(badJson.errors[0].path, "origin");
  assert.match(badJson.errors[0].source, /file \(/u);

  // Help works cleanly on `config`.
  const helpRes = runCli(["config", "--help"]);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /kiroshi config validate/u);
  assert.match(helpRes.stdout, /kiroshi config show/u);
});

test("formatConfigShowYaml and formatConfigShowJson work directly on validated layered configs", () => {
  const loaded = loadLayeredConfig({
    cliOptions: { state: "/tmp/s", role: "controller" },
    env: {},
    skipDefaultDiscovery: true,
  });
  validateEffectiveConfiguration(loaded);
  const yamlOut = formatConfigShowYaml(loaded);
  const jsonOut = JSON.parse(formatConfigShowJson(loaded));
  assert.match(yamlOut, /role: controller/u);
  assert.equal(jsonOut.config.role, "controller");
  assert.equal(jsonOut.provenance.role, "cli (--role)");
  assert.equal(resolveConfiguration({ state: "/tmp/s" }, {}).role, "combined");
  assert.throws(() => resolveConfiguration({}, {}), ConfigurationError);
});

test("Round 1 regressions: YAML syntax errors omit inline secrets, proxy userinfo is redacted, and lower-layer invalid formats fail before merging", () => {
  const root = join(scratch, "r1-regressions");
  mkdirSync(root, { recursive: true });

  // Finding 2: malformed YAML with inline credential must NEVER print the credential in error output.
  const badYaml = join(root, "malformed-secret.yml");
  writeFileSync(
    badYaml,
    "oidc:\n  client-secret:\n    value: SECRET_MUST_NOT_LEAK_IN_YAML_ERROR\n  bad: [unterminated\n",
  );
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: badYaml }, env: {} }),
    (err) =>
      err instanceof ConfigValidationError &&
      /Invalid YAML syntax/u.test(err.message) &&
      !err.message.includes("SECRET_MUST_NOT_LEAK_IN_YAML_ERROR"),
  );
  const badValJson = runCli(["config", "validate", "--config", badYaml, "--json"]);
  assert.equal(badValJson.status, 2);
  assert.equal(badValJson.stdout.includes("SECRET_MUST_NOT_LEAK_IN_YAML_ERROR"), false);
  assert.equal(badValJson.stderr.includes("SECRET_MUST_NOT_LEAK_IN_YAML_ERROR"), false);

  // Finding 3: Vault proxy URL credentials are redacted in config show (YAML & JSON) and invalid-proxy diagnostics.
  const proxyCfg = join(root, "proxy-cred.yml");
  writeFileSync(
    proxyCfg,
    [
      "role: controller",
      `state: ${join(root, "state")}`,
      "vault:",
      "  address: https://vault.lan:8200",
      "  proxy: http://proxyuser:PROXY_PASS_MUST_NOT_LEAK@proxy.lan:3128",
      "  auth:",
      "    mode: none",
    ].join("\n"),
  );
  const proxyShowJson = runCli(["config", "show", "--config", proxyCfg, "--json"]);
  assert.equal(proxyShowJson.status, 0, proxyShowJson.stderr);
  assert.equal(proxyShowJson.stdout.includes("PROXY_PASS_MUST_NOT_LEAK"), false);
  assert.equal(proxyShowJson.stdout.includes("proxyuser"), false);
  assert.equal(JSON.parse(proxyShowJson.stdout).config.vault.proxy, "http://<redacted>@proxy.lan:3128/");
  const proxyShowYaml = runCli(["config", "show", "--config", proxyCfg]);
  assert.equal(proxyShowYaml.status, 0, proxyShowYaml.stderr);
  assert.equal(proxyShowYaml.stdout.includes("PROXY_PASS_MUST_NOT_LEAK"), false);
  assert.match(proxyShowYaml.stdout, /proxy: http:\/\/<redacted>@proxy\.lan:3128\//u);

  const badProxyCfg = join(root, "bad-proxy-cred.yml");
  writeFileSync(badProxyCfg, "state: /tmp/s\nvault:\n  proxy: ftp://proxyuser:BAD_PROXY_SECRET@proxy.lan:3128\n");
  assert.throws(
    () => loadLayeredConfig({ cliOptions: { config: badProxyCfg }, env: {} }),
    (err) =>
      err instanceof ConfigValidationError &&
      !err.message.includes("BAD_PROXY_SECRET") &&
      !err.message.includes("proxyuser") &&
      /must be a valid http:\/\/ or https:\/\/ URL/u.test(err.message),
  );

  // Finding 6: lower-layer invalid origin/listen/issuer/server formats fail per-layer even when CLI supplies valid overrides.
  const badLowerFormats = join(root, "bad-lower-formats.yml");
  writeFileSync(badLowerFormats, "state: /tmp/s\norigin: not-an-origin\nlisten: wrongport\n");
  const overridden = runCli([
    "config",
    "validate",
    "--config",
    badLowerFormats,
    "--origin",
    "http://127.0.0.1:3780",
    "--listen",
    "127.0.0.1:3780",
  ]);
  assert.equal(overridden.status, 2);
  assert.match(overridden.stderr, /origin/u);
  assert.match(overridden.stderr, /listen/u);

  // Finding 5: published Draft 2020-12 schema accepts vault.auth objects and rejects unknown keys inside them.
  const schema = loadConfigurationSchema();
  const validDoc = parseYaml(
    "role: controller\nstate: /var/lib/kiroshi\nvault:\n  address: unix:///run/openbao/bao.sock\n  auth:\n    mode: none\n",
  );
  assert.deepEqual(validateDraft202012(schema, validDoc), []);
  const invalidAuthDoc = parseYaml(
    "role: controller\nstate: /var/lib/kiroshi\nvault:\n  address: unix:///run/openbao/bao.sock\n  auth:\n    mode: none\n    extra: bad\n",
  );
  assert.ok(validateDraft202012(schema, invalidAuthDoc).length > 0);

  // Finding 10: Vault auth shared fields preserve method-specific descriptions and do not set a universal approle default.
  const reg = deriveConfigRegistry();
  const mountField = reg.byPath.get("vault.auth.mount");
  assert.equal(mountField.defaultValue, undefined);
  assert.match(mountField.description, /approle/u);
  assert.match(mountField.description, /kubernetes/u);
  assert.match(mountField.description, /cert/u);
  const modeField = reg.byPath.get("vault.auth.mode");
  assert.match(modeField.description, /`token`/u);
  assert.match(modeField.description, /`approle`/u);
  assert.match(modeField.description, /`kubernetes`/u);
  assert.match(modeField.description, /`cert`/u);
});

test("Round 1 regressions: container healthcheck follows PID 1 CLI --config args", async () => {
  const root = join(scratch, "r1-packaging");
  mkdirSync(root, { recursive: true });

  // Finding 9: healthcheck reads /proc/1/cmdline and evaluates PID 1's actual --config (custom HTTPS port & Agent role).
  const extracted = extractConfigArgsFromCmdline([
    "node",
    "/usr/local/bin/kiroshi-service",
    "run",
    "--config",
    "/etc/custom/kiroshi.yml",
    "--rollback",
    "--listen",
    "0.0.0.0:9443",
  ]);
  assert.deepEqual(extracted, {
    subcommand: "run",
    configArgs: ["--config", "/etc/custom/kiroshi.yml", "--listen", "0.0.0.0:9443"],
  });

  const httpsYaml = join(root, "https-custom.yml");
  writeFileSync(
    httpsYaml,
    [
      "role: controller",
      `state: ${join(root, "https-state")}`,
      "origin: https://kiroshi.lan:9443",
      "listen: 0.0.0.0:9443",
      "tls:",
      "  cert: /tls/cert.pem",
      "  key: /tls/key.pem",
    ].join("\n"),
  );
  const cmdlineHttps = join(root, "cmdline-https");
  writeFileSync(cmdlineHttps, ["node", BIN, "run", "--config", httpsYaml].join("\0"));
  const probedUrls = [];
  const okHttps = await runHealthcheck({
    cmdlinePath: cmdlineHttps,
    execConfigShow: (args, env) => {
      const res = runCli(["config", "show", "--json", ...args], { env });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout).config;
    },
    probeHttp: async (url) => {
      probedUrls.push(url);
      return true;
    },
  });
  assert.equal(okHttps, true);
  assert.deepEqual(probedUrls, ["https://127.0.0.1:9443/healthz"]);

  const agentState = join(root, "custom-agent-state");
  mkdirSync(agentState, { recursive: true });
  writeFileSync(join(agentState, "agent-key.pem"), "stub", { mode: 0o600 });
  const agentYaml = join(root, "agent-custom.yml");
  writeFileSync(
    agentYaml,
    [
      "role: agent",
      `state: ${agentState}`,
      "agent:",
      "  controller: https://kiroshi.lan:8443",
      "  server: http://127.0.0.1:3773",
    ].join("\n"),
  );
  const cmdlineAgent = join(root, "cmdline-agent");
  writeFileSync(cmdlineAgent, ["node", BIN, "run", "-c", agentYaml].join("\0"));
  const okAgent = await runHealthcheck({
    cmdlinePath: cmdlineAgent,
    execConfigShow: (args, env) => {
      const res = runCli(["config", "show", "--json", ...args], { env });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout).config;
    },
  });
  assert.equal(okAgent, true);

  // Explicit `agent` subcommand with only `agent.state` (omitting `role`) passes healthcheck.
  const explicitAgentState = join(root, "explicit-agent-state");
  mkdirSync(explicitAgentState, { recursive: true });
  writeFileSync(join(explicitAgentState, "agent-key.pem"), "stub", { mode: 0o600 });
  const explicitAgentYaml = join(root, "agent-subcommand.yml");
  writeFileSync(
    explicitAgentYaml,
    [
      "agent:",
      `  state: ${explicitAgentState}`,
      "  controller: https://kiroshi.lan:8443",
      "  server: http://127.0.0.1:3773",
    ].join("\n"),
  );
  const cmdlineExplicitAgent = join(root, "cmdline-explicit-agent");
  writeFileSync(cmdlineExplicitAgent, ["node", BIN, "agent", "--config", explicitAgentYaml].join("\0"));
  const okExplicitAgent = await runHealthcheck({
    cmdlinePath: cmdlineExplicitAgent,
    execConfigShow: (args, env) => {
      const res = runCli(["config", "show", "--json", ...args], { env });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout).config;
    },
  });
  assert.equal(okExplicitAgent, true);
});

test("the Dev Container Feature's launcher keeps user settings above the Feature's options", () => {
  const root = join(scratch, "feature-launcher");
  const versionDir = join(root, "service-home", ".local", "share", "kiroshi", "current");
  mkdirSync(join(versionDir, "bin"), { recursive: true });
  symlinkSync(process.execPath, join(versionDir, "node"));
  const captured = join(root, "captured.json");
  // Answers `config` as Kiroshi does, and records how the launcher starts everything else.
  writeFileSync(
    join(versionDir, "bin", "kiroshi"),
    `const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "config") {
  const testConfig = require("node:path").join(process.env.HOME, ".config", "kiroshi", "config.yml");
  const env = { ...process.env, KIROSHI_CONFIG: testConfig };
  process.exit(spawnSync(process.execPath, [${JSON.stringify(BIN)}, ...args], { env, stdio: "inherit" }).status ?? 1);
}
const { KIROSHI_AGENT_SERVER: server = null } = process.env;
require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ args, server, ...(process.env.KIROSHI_LISTEN === ":4000" && { malformedListen: true }) }));
`,
  );

  const launcher = fileURLToPath(new URL("../../../packaging/devcontainer-feature/src/kiroshi/kiroshi-service", import.meta.url));
  let homes = 0;
  const launch = ({ configFile = "", listen = "", yaml = null, env = {} }) => {
    const home = join(root, `home-${(homes += 1)}`);
    mkdirSync(join(home, ".config", "kiroshi"), { recursive: true });
    writeFileSync(join(home, ".config", "kiroshi", "config.yml"), yaml ?? "{}\n");
    const featureEnv = join(home, "config.env");
    writeFileSync(
      featureEnv,
      [
        `KIROSHI_SERVICE_HOME=${JSON.stringify(join(root, "service-home"))}`,
        "KIROSHI_FEATURE_ROLE=combined",
        `KIROSHI_FEATURE_CONFIG_FILE=${JSON.stringify(configFile)}`,
        'KIROSHI_FEATURE_SERVER_URL="http://127.0.0.1:3773"',
        `KIROSHI_FEATURE_LISTEN=${JSON.stringify(listen)}`,
        `KIROSHI_FEATURE_ORIGIN=${JSON.stringify(listen && "https://kiroshi.lan")}`,
        "",
      ].join("\n"),
    );
    const res = spawnSync("bash", [launcher], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, KIROSHI_FEATURE_ENV: featureEnv, KIROSHI_STATE: join(home, "state"), ...env },
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(readFileSync(captured, "utf8"));
  };
  const oidc = { KIROSHI_OIDC_ISSUER: "https://idp.example.com", KIROSHI_OIDC_CLIENT_ID: "kiroshi-devc" };
  const run = ["run", "--retry-enroll"];

  // configFile is passed through, and nothing from the Feature is added to it.
  const configFile = join(root, "devc-agent.yml");
  assert.deepEqual(launch({ configFile }), { args: ["run", "--config", configFile, "--retry-enroll"], server: null });
  // Without sign-in a local Agent is invalid, so serverUrl is not applied.
  assert.deepEqual(launch({}), { args: run, server: null });
  // Sign-in from the environment applies serverUrl.
  assert.deepEqual(launch({ env: oidc }), { args: run, server: "http://127.0.0.1:3773" });
  // A serverUrl that Kiroshi refuses, here its own origin, is passed on so that Kiroshi stops with the reason.
  const clash = { KIROSHI_ORIGIN: "http://127.0.0.1:3773", KIROSHI_LISTEN: "127.0.0.1:3773" };
  assert.deepEqual(launch({ env: { ...oidc, ...clash } }), { args: run, server: "http://127.0.0.1:3773" });
  // A server from the environment or YAML is kept.
  assert.deepEqual(launch({ env: { ...oidc, KIROSHI_AGENT_SERVER: "http://127.0.0.1:4999" } }), {
    args: run, server: "http://127.0.0.1:4999",
  });
  const yaml = "agent:\n  server: http://127.0.0.1:4888\n";
  assert.deepEqual(launch({ env: oidc, yaml }), { args: run, server: null });
  // A server in YAML that Kiroshi refuses is not replaced, so that Kiroshi stops with the reason.
  assert.deepEqual(launch({ env: oidc, yaml: "agent:\n  server: http://127.0.0.1:3780\n" }), { args: run, server: null });
  // An agent.state in YAML without a server gets the Feature's serverUrl.
  assert.deepEqual(launch({ env: oidc, yaml: `agent:\n  state: ${join(root, "custom-agent-state")}\n` }), {
    args: run, server: "http://127.0.0.1:3773",
  });
  // A Controller has no local Agent, wherever the role comes from.
  assert.deepEqual(launch({ env: { ...oidc, KIROSHI_ROLE: "controller" } }), { args: run, server: null });
  assert.deepEqual(launch({ env: oidc, yaml: "role: controller\n" }), { args: run, server: null });
  // With dnsName, the address that Caddy proxies to and the origin it serves win over every other source, except in an Agent, which has none.
  const listen = "127.0.0.1:3780";
  const managed = ["--listen", listen, "--origin", "https://kiroshi.lan"];
  assert.deepEqual(launch({ listen, env: { KIROSHI_LISTEN: "127.0.0.1:4000" } }).args, ["run", ...managed, "--retry-enroll"]);
  // The managed origin also counts when the launcher decides whether sign-in is valid.
  assert.deepEqual(launch({ listen, env: { ...oidc, KIROSHI_ORIGIN: "http://127.0.0.1:3780" }, yaml: "origin: http://old.lan:3780\n" }), {
    args: ["run", ...managed, "--retry-enroll"], server: "http://127.0.0.1:3773",
  });
  // Kiroshi checks a variable before a flag replaces it, so a malformed one must not reach it.
  assert.equal(launch({ listen, env: { KIROSHI_LISTEN: ":4000" } }).malformedListen, undefined);
  writeFileSync(configFile, `role: controller\nstate: ${root}\nlisten: 127.0.0.1:4000\n`);
  assert.deepEqual(launch({ listen, configFile }).args, ["run", "--config", configFile, ...managed, "--retry-enroll"]);
  assert.deepEqual(launch({ listen, env: { KIROSHI_ROLE: "agent", KIROSHI_AGENT_CONTROLLER: "https://kiroshi.lan", KIROSHI_AGENT_SERVER: "http://127.0.0.1:3773" } }).args, run);
});

test("Round 2 regressions: YAML parse headlines and malformed proxy URLs never echo user input", () => {
  const root = join(scratch, "round2-redaction");
  mkdirSync(root, { recursive: true });

  // Duplicate key containing a secret sentinel: yaml@2.9.1's err.message includes the key text,
  // so our static diagnostic must omit err.message completely.
  const dupKeySecret = "SECRET-KEY-SENTINEL-777";
  const dupYaml = join(root, "dup.yml");
  writeFileSync(dupYaml, `state: ./s\n${dupKeySecret}: 1\n${dupKeySecret}: 2\n`);
  const dupRes = runCli(["config", "validate", "--config", dupYaml, "--json"]);
  assert.equal(dupRes.status, 2);
  assert.doesNotMatch(`${dupRes.stdout}\n${dupRes.stderr}`, new RegExp(dupKeySecret));
  assert.match(dupRes.stdout, /Invalid YAML syntax \(DUPLICATE_KEY at line/u);

  // Malformed proxy URL containing credentials that URL.parse rejects: never echo the invalid value.
  const rawSecretProxy = "badscheme://proxyuser:MALFORMED-PROXY-SECRET-888@host:notaport";
  const badProxyYaml = join(root, "bad-proxy.yml");
  writeFileSync(badProxyYaml, `state: ./s\nvault:\n  proxy: ${JSON.stringify(rawSecretProxy)}\n`);
  const badProxyRes = runCli(["config", "validate", "--config", badProxyYaml, "--json"]);
  assert.equal(badProxyRes.status, 2);
  assert.doesNotMatch(`${badProxyRes.stdout}\n${badProxyRes.stderr}`, /MALFORMED-PROXY-SECRET-888|proxyuser/u);
  assert.match(badProxyRes.stdout, /must be a valid http:\/\/ or https:\/\/ URL/u);
});
