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

# Resolve the exact effective configuration (respecting /etc/kiroshi/config.yml, user config.yml,
# --config / KIROSHI_CONFIG, and env vars) without reading secret files or contacting Vault.
EFFECTIVE_JSON="$("${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" config show --json "${SUPERVISE_ARGS[@]}")"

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
elif [ "${EFF_ROLE}" = "combined" ] && [ -n "${EFF_OIDC_ISSUER}" ]; then
  # When OIDC sign-in is enabled at runtime via env without an explicit agent.server in YAML/env,
  # apply the Feature default serverUrl (only if not using an explicit configFile).
  if [ -z "${EFF_AGENT_SERVER}" ] && [ -z "${CONFIG_FILE}" ] && [ -n "${KIROSHI_FEATURE_SERVER_URL:-}" ]; then
    export KIROSHI_AGENT_SERVER="${KIROSHI_FEATURE_SERVER_URL}"
  fi
  if [ -z "${EFF_ENROLL_KIND}" ] && [ -z "${CONFIG_FILE}" ] && [ -n "${KIROSHI_FEATURE_ENROLL_CODE_FILE:-}" ] && [ -f "${KIROSHI_FEATURE_ENROLL_CODE_FILE}" ]; then
    export KIROSHI_AGENT_ENROLL_CODE_FILE="${KIROSHI_FEATURE_ENROLL_CODE_FILE}"
  fi
fi

exec "${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" supervise start \
  "${SUPERVISE_ARGS[@]}" \
  -- "${CHILD_ARGS[@]}"
