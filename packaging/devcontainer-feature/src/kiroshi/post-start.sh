#!/usr/bin/env bash
# postStartCommand hook for the Kiroshi Dev Container Feature.
# Feature defaults live in /etc/kiroshi/config.yml (system layer) so user YAML files,
# configFile (--config), and environment variables follow Kiroshi's normal precedence ladder
# without Feature defaults overriding them as CLI flags.
set -euo pipefail

KIROSHI_SHARE="${KIROSHI_SHARE:-/usr/local/share/kiroshi}"
# shellcheck source=/dev/null
source "${KIROSHI_SHARE}/config.env"

CONFIG_FILE="${KIROSHI_CONFIG:-${KIROSHI_FEATURE_CONFIG_FILE:-}}"

SUPERVISE_ARGS=()
if [ -n "${CONFIG_FILE}" ]; then
  SUPERVISE_ARGS+=(--config "${CONFIG_FILE}")
fi
if [ -n "${KIROSHI_ROLE_OVERRIDE:-}" ]; then
  SUPERVISE_ARGS+=(--role "${KIROSHI_ROLE_OVERRIDE}")
fi
if [ -n "${KIROSHI_STATE_OVERRIDE:-}" ]; then
  SUPERVISE_ARGS+=(--state "${KIROSHI_STATE_OVERRIDE}")
fi
if [ -n "${KIROSHI_READY_TIMEOUT_MS:-}" ]; then
  SUPERVISE_ARGS+=(--supervisor-ready-timeout "${KIROSHI_READY_TIMEOUT_MS}ms")
fi
if [ -n "${KIROSHI_MAX_RESTARTS:-}" ]; then
  SUPERVISE_ARGS+=(--supervisor-max-restarts "${KIROSHI_MAX_RESTARTS}")
fi

# When using default file discovery (no explicit --config / configFile) in combined mode with
# OIDC enabled, evaluate the Feature's serverUrl and existing enrollCodeFile defaults independently
# BEFORE effective validation so neither overrides user YAML/env settings and both remain available
# whether agent.server comes from Feature defaults, user YAML, or environment variables.
if [ -z "${CONFIG_FILE}" ] && { [ -n "${KIROSHI_FEATURE_SERVER_URL:-}" ] || [ -n "${KIROSHI_FEATURE_ENROLL_CODE_FILE:-}" ]; }; then
  FEATURE_FALLBACK="$("${KIROSHI_NODE_BIN}" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    const { parseArgs } = require("node:util");
    const binReal = fs.realpathSync(process.argv[1]);
    const cfgMod = path.resolve(path.dirname(binReal), "../src/config/index.mjs");
    if (!fs.existsSync(cfgMod)) {
      console.log("{}");
      process.exit(0);
    }
    import(pathToFileURL(fs.realpathSync(cfgMod)).href)
      .then(({ loadLayeredConfig, buildConfigCliOptionDefs }) => {
        const { values } = parseArgs({
          args: process.argv.slice(2),
          options: buildConfigCliOptionDefs(),
          strict: false,
          allowPositionals: true,
        });
        const loaded = loadLayeredConfig({ cliOptions: values, env: process.env });
        const cfg = loaded.config || {};
        const role = cfg.role || "combined";
        const isCombinedOidc = role === "combined" && Boolean(cfg.oidc && cfg.oidc.issuer);
        const needsServer = isCombinedOidc && !(cfg.agent && cfg.agent.server);
        const needsEnroll = isCombinedOidc && !(cfg.agent && cfg.agent["enroll-code"]);
        console.log(JSON.stringify({ needsServer, needsEnroll }));
      })
      .catch(() => console.log("{}"));
  ' "${KIROSHI_BIN}" "${SUPERVISE_ARGS[@]}" 2>/dev/null || echo "{}")"
  SERVER_AVAILABLE=1
  if printf '%s' "${FEATURE_FALLBACK}" | grep -q '"needsServer":true'; then
    if [ -z "${KIROSHI_AGENT_SERVER:-}" ] && [ -n "${KIROSHI_FEATURE_SERVER_URL:-}" ]; then
      export KIROSHI_AGENT_SERVER="${KIROSHI_FEATURE_SERVER_URL}"
    else
      SERVER_AVAILABLE=0
    fi
  fi
  if [ "${SERVER_AVAILABLE}" -eq 1 ] && printf '%s' "${FEATURE_FALLBACK}" | grep -q '"needsEnroll":true' && [ -n "${KIROSHI_FEATURE_ENROLL_CODE_FILE:-}" ] && [ -f "${KIROSHI_FEATURE_ENROLL_CODE_FILE}" ]; then
    export KIROSHI_AGENT_ENROLL_CODE_FILE="${KIROSHI_FEATURE_ENROLL_CODE_FILE}"
  fi
fi

# Resolve the exact effective configuration (respecting /etc/kiroshi/config.yml, user config.yml,
# --config / KIROSHI_CONFIG, and env vars) without reading secret files or contacting Vault.
# Surface any validation diagnostic directly on stderr instead of swallowing it.
ERR_FILE="$(mktemp)"
set +e
EFFECTIVE_JSON="$("${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" config show --json "${SUPERVISE_ARGS[@]}" 2>"${ERR_FILE}")"
rc=$?
set -e
if [ "${rc}" -ne 0 ]; then
  if [ -s "${ERR_FILE}" ]; then
    cat "${ERR_FILE}" >&2
  fi
  if [ -n "${EFFECTIVE_JSON}" ]; then
    printf '%s\n' "${EFFECTIVE_JSON}" >&2
  fi
  rm -f "${ERR_FILE}"
  exit "${rc}"
fi
rm -f "${ERR_FILE}"

eval "$("${KIROSHI_NODE_BIN}" -e '
const data = JSON.parse(process.argv[1]).config || {};
const role = data.role || "combined";
const state = (role === "agent" ? (data.agent && data.agent.state) : null) || data.state || "";
const oidcIssuer = (data.oidc && data.oidc.issuer) || "";
const agentServer = (data.agent && data.agent.server) || "";
const enroll = (data.agent && data.agent["enroll-code"]) || null;
const enrollKind = enroll ? (enroll.file ? "file" : enroll.vault ? "vault" : enroll.command ? "command" : enroll.value ? "value" : "other") : "";
const enrollFile = (enroll && enroll.file) || "";
const q = String.fromCharCode(39);
const esc = (s) => q + String(s).split(q).join(q + "\\\\" + q + q) + q;
console.log("EFF_ROLE=" + esc(role));
console.log("EFF_STATE=" + esc(state));
console.log("EFF_OIDC_ISSUER=" + esc(oidcIssuer));
console.log("EFF_AGENT_SERVER=" + esc(agentServer));
console.log("EFF_ENROLL_KIND=" + esc(enrollKind));
console.log("EFF_ENROLL_FILE=" + esc(enrollFile));
' "${EFFECTIVE_JSON}")"

if [ -z "${EFF_STATE}" ]; then
  echo "kiroshi post-start: state is required in configuration." >&2
  exit 2
fi

mkdir -p "${EFF_STATE}"
chmod 0700 "${EFF_STATE}"

CHILD_ARGS=()

if [ "${EFF_ROLE}" = "agent" ]; then
  CHILD_ARGS+=(--retry-enroll)
  if [ ! -f "${EFF_STATE}/identity.json" ]; then
    if [ "${EFF_ENROLL_KIND}" = "file" ]; then
      if [ ! -f "${EFF_ENROLL_FILE}" ]; then
        echo "kiroshi post-start: Agent at ${EFF_STATE} is not enrolled and configured enrollCodeFile '${EFF_ENROLL_FILE}' does not exist. Mint a single-use code on the Controller (POST /api/agents/enrollment-codes) and write it to ${EFF_ENROLL_FILE} (mode 0600)." >&2
        exit 2
      fi
    elif [ -z "${EFF_ENROLL_KIND}" ]; then
      echo "kiroshi post-start: Agent at ${EFF_STATE} is not enrolled yet. Configure agent.enroll-code (file, Vault, or command) with a single-use code from the Controller (POST /api/agents/enrollment-codes)." >&2
      exit 2
    fi
  fi
fi

exec "${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" supervise start \
  "${SUPERVISE_ARGS[@]}" \
  -- "${CHILD_ARGS[@]}"
