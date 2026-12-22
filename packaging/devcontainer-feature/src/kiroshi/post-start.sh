#!/usr/bin/env bash
# postStartCommand hook for the Kiroshi Dev Container Feature.
# Runs as the development user, reuses an already-running supervisor on repeated starts,
# waits up to KIROSHI_FEATURE_READY_TIMEOUT_MS for readiness, and exits non-zero on failure.
set -euo pipefail

KIROSHI_SHARE="/usr/local/share/kiroshi"
# shellcheck source=/dev/null
source "${KIROSHI_SHARE}/config.env"

ROLE="${KIROSHI_ROLE_OVERRIDE:-${KIROSHI_ROLE}}"
STATE="${KIROSHI_STATE_OVERRIDE:-${KIROSHI_STATE}}"
CONFIG_FILE="${KIROSHI_CONFIG:-${KIROSHI_FEATURE_CONFIG_FILE:-}}"
READY_TIMEOUT_MS="${KIROSHI_READY_TIMEOUT_MS:-${KIROSHI_FEATURE_READY_TIMEOUT_MS:-30000}}"
MAX_RESTARTS="${KIROSHI_MAX_RESTARTS:-${KIROSHI_FEATURE_MAX_RESTARTS:-5}}"

mkdir -p "${STATE}"
chmod 0700 "${STATE}"

SUPERVISE_ARGS=(--state "${STATE}" --role "${ROLE}" --supervisor-ready-timeout "${READY_TIMEOUT_MS}ms" --supervisor-max-restarts "${MAX_RESTARTS}")
[ -n "${CONFIG_FILE}" ] && SUPERVISE_ARGS+=(--config "${CONFIG_FILE}")

CHILD_ARGS=()

if [ "${ROLE}" = "agent" ]; then
  # Agent-only mode: starts NO frontend HTTP listener and NO scheduler; connects outbound only.
  CONTROLLER="${KIROSHI_AGENT_CONTROLLER:-${KIROSHI_FEATURE_CONTROLLER_ORIGIN}}"
  SERVER="${KIROSHI_AGENT_SERVER:-${KIROSHI_FEATURE_SERVER_URL}}"
  CA_CERT="${KIROSHI_AGENT_CA_CERT:-${KIROSHI_FEATURE_CA_CERT}}"
  ENROLL_FILE="${KIROSHI_AGENT_ENROLL_CODE_FILE:-${KIROSHI_FEATURE_ENROLL_CODE_FILE}}"

  if [ -z "${CONTROLLER}" ] && [ -z "${CONFIG_FILE}" ]; then
    echo "kiroshi post-start: controllerOrigin (or KIROSHI_AGENT_CONTROLLER) is required in agent role." >&2
    exit 2
  fi
  if [ -z "${SERVER}" ] && [ -z "${CONFIG_FILE}" ]; then
    echo "kiroshi post-start: serverUrl (or KIROSHI_AGENT_SERVER) is required in agent role." >&2
    exit 2
  fi

  [ -n "${CONTROLLER}" ] && CHILD_ARGS+=(--agent-controller "${CONTROLLER}")
  [ -n "${SERVER}" ] && CHILD_ARGS+=(--agent-server "${SERVER}")
  CHILD_ARGS+=(--retry-enroll)
  [ -n "${CA_CERT}" ] && CHILD_ARGS+=(--agent-ca-cert "${CA_CERT}")
  if [ ! -f "${STATE}/identity.json" ]; then
    if [ -n "${ENROLL_FILE}" ]; then
      if [ ! -f "${ENROLL_FILE}" ]; then
        echo "kiroshi post-start: Agent at ${STATE} is not enrolled and configured enrollCodeFile '${ENROLL_FILE}' does not exist. Mint a single-use code on the Controller (POST /api/agents/enrollment-codes) and write it to ${ENROLL_FILE} (mode 0600)." >&2
        exit 2
      fi
      CHILD_ARGS+=(--agent-enroll-code-file "${ENROLL_FILE}")
    elif [ -z "${KIROSHI_AGENT_ENROLL_CODE_VALUE:-}" ] && [ -z "${KIROSHI_AGENT_ENROLL_CODE_COMMAND:-}" ] && [ -z "${KIROSHI_AGENT_ENROLL_CODE_VAULT_PATH:-}" ] && [ -z "${CONFIG_FILE}" ]; then
      echo "kiroshi post-start: Agent at ${STATE} is not enrolled yet. Configure enrollCodeFile (or a YAML/Vault/command secret source) with a single-use code from the Controller (POST /api/agents/enrollment-codes)." >&2
      exit 2
    fi
  elif [ -n "${ENROLL_FILE}" ] && [ -f "${ENROLL_FILE}" ]; then
    CHILD_ARGS+=(--agent-enroll-code-file "${ENROLL_FILE}")
  fi
else
  # Combined or controller role: listens on 0.0.0.0:<port> inside container for Dev Container port forwarding.
  PORT="${KIROSHI_PORT:-${KIROSHI_FEATURE_PORT:-3780}}"
  ORIGIN="${KIROSHI_ORIGIN:-${KIROSHI_FEATURE_ORIGIN:-http://127.0.0.1:${PORT}}}"
  LISTEN="${KIROSHI_LISTEN:-0.0.0.0:${PORT}}"
  OIDC_ISSUER="${KIROSHI_OIDC_ISSUER:-${KIROSHI_FEATURE_OIDC_ISSUER}}"
  OIDC_CLIENT_ID="${KIROSHI_OIDC_CLIENT_ID:-${KIROSHI_FEATURE_OIDC_CLIENT_ID}}"
  OIDC_SECRET_FILE="${KIROSHI_OIDC_CLIENT_SECRET_FILE:-${KIROSHI_FEATURE_OIDC_CLIENT_SECRET_FILE}}"
  OIDC_REDIRECT_URI="${KIROSHI_OIDC_REDIRECT_URI:-${KIROSHI_FEATURE_OIDC_REDIRECT_URI}}"
  OWNERS="${KIROSHI_OWNERS:-${KIROSHI_FEATURE_OWNERS}}"
  PAIRING_ORIGINS="${KIROSHI_PAIRING_ORIGINS:-${KIROSHI_FEATURE_PAIRING_ORIGINS}}"

  if [ -z "${CONFIG_FILE}" ]; then
    CHILD_ARGS+=(--origin "${ORIGIN}" --listen "${LISTEN}")
  fi
  [ -n "${OIDC_ISSUER}" ] && CHILD_ARGS+=(--oidc-issuer "${OIDC_ISSUER}")
  [ -n "${OIDC_CLIENT_ID}" ] && CHILD_ARGS+=(--oidc-client-id "${OIDC_CLIENT_ID}")
  [ -n "${OIDC_SECRET_FILE}" ] && CHILD_ARGS+=(--oidc-client-secret-file "${OIDC_SECRET_FILE}")
  [ -n "${OIDC_REDIRECT_URI}" ] && CHILD_ARGS+=(--oidc-redirect-uri "${OIDC_REDIRECT_URI}")
  [ -n "${OWNERS}" ] && CHILD_ARGS+=(--owners "${OWNERS}")
  [ -n "${PAIRING_ORIGINS}" ] && CHILD_ARGS+=(--pairing-origins "${PAIRING_ORIGINS}")

  if [ "${ROLE}" = "combined" ] && [ -n "${OIDC_ISSUER}" ]; then
    SERVER="${KIROSHI_AGENT_SERVER:-${KIROSHI_FEATURE_SERVER_URL}}"
    ENROLL_FILE="${KIROSHI_AGENT_ENROLL_CODE_FILE:-${KIROSHI_FEATURE_ENROLL_CODE_FILE}}"
    [ -n "${SERVER}" ] && CHILD_ARGS+=(--agent-server "${SERVER}")
    [ -n "${ENROLL_FILE}" ] && [ -f "${ENROLL_FILE}" ] && CHILD_ARGS+=(--agent-enroll-code-file "${ENROLL_FILE}")
  fi
fi

exec "${KIROSHI_NODE_BIN}" "${KIROSHI_BIN}" supervise start \
  "${SUPERVISE_ARGS[@]}" \
  -- "${CHILD_ARGS[@]}"
