#!/usr/bin/env bash
# Build-time install script for the Kiroshi Dev Container Feature
# (ghcr.io/wyrd-company/kiroshi-features/kiroshi).
#
# - Provisions a compatible Node.js runtime (>=26.14.0) if not already installed.
# - Verifies SHA-512 SRI integrity (when configured) and installs the exact pinned
#   `@wyrd-company/kiroshi` npm package with lifecycle scripts disabled.
# - Installs the postStartCommand supervisor hook and stop/status helpers under
#   `/usr/local/share/kiroshi/`, storing only non-secret configuration.
# - Prepares `/var/lib/kiroshi` owned by the development user (`_REMOTE_USER`) with mode 0700
#   so the scoped Dev Container volume inherits private ownership.
set -euo pipefail

FEATURE_DIR="$(cd "$(dirname "$0")" && pwd)"
KIROSHI_SHARE="/usr/local/share/kiroshi"
KIROSHI_STATE_DIR="/var/lib/kiroshi"

VERSION="${VERSION:-0.1.0}"
PACKAGEINTEGRITY="${PACKAGEINTEGRITY:-}"
NPMREGISTRY="${NPMREGISTRY:-https://registry.npmjs.org}"
NODEVERSION="${NODEVERSION:-26.14.0}"
CONFIGFILE="${CONFIGFILE:-}"
ROLE="${ROLE:-combined}"
PORT="${PORT:-3780}"
ORIGIN="${ORIGIN:-http://127.0.0.1:3780}"
CONTROLLERORIGIN="${CONTROLLERORIGIN:-}"
SERVERURL="${SERVERURL:-http://127.0.0.1:3773}"
OIDCISSUER="${OIDCISSUER:-}"
OIDCCLIENTID="${OIDCCLIENTID:-}"
OIDCCLIENTSECRETFILE="${OIDCCLIENTSECRETFILE:-}"
OIDCREDIRECTURI="${OIDCREDIRECTURI:-}"
OWNERS="${OWNERS:-}"
PAIRINGORIGINS="${PAIRINGORIGINS:-}"
CACERT="${CACERT:-}"
ENROLLCODEFILE="${ENROLLCODEFILE:-}"
READYTIMEOUTMS="${READYTIMEOUTMS:-30000}"
MAXRESTARTS="${MAXRESTARTS:-5}"

REMOTE_USER="${_REMOTE_USER:-root}"

case "${ROLE}" in
  combined|controller|agent) ;;
  *)
    echo "kiroshi feature: invalid role '${ROLE}' (expected combined, controller, or agent)." >&2
    exit 2
    ;;
esac

mkdir -p "${KIROSHI_SHARE}"

# Ensure Node.js >= 26.14.0 is available; provision verified official Node.js tarball if needed.
node_compatible() {
  local bin="$1"
  [ -x "${bin}" ] || return 1
  "${bin}" -e 'const [ma,mi,pa]=process.versions.node.split(".").map(Number);process.exit((ma>26||(ma===26&&(mi>14||(mi===14&&pa>=0))))?0:1);' 2>/dev/null
}

NODE_BIN=""
if command -v node >/dev/null 2>&1 && node_compatible "$(command -v node)"; then
  NODE_BIN="$(command -v node)"
else
  ARCH="$(uname -m)"
  case "${ARCH}" in
    x86_64) NODE_ARCH="x64" ;;
    aarch64|arm64) NODE_ARCH="arm64" ;;
    *)
      echo "kiroshi feature: unsupported architecture ${ARCH}" >&2
      exit 1
      ;;
  esac

  # Ensure an HTTPS downloader is available (prefer existing curl, then existing node fetch,
  # otherwise install curl + ca-certificates via the container's package manager).
  # Uses .tar.gz so tar -xzf works on minimal Debian slim bases without xz-utils.
  download_url() {
    local url="$1"
    local dest="$2"
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL "${url}" -o "${dest}"
    elif command -v node >/dev/null 2>&1; then
      node -e '
        const fs = require("node:fs");
        const [u, d] = process.argv.slice(1);
        fetch(u).then(async (r) => {
          if (!r.ok) throw new Error("HTTP " + r.status + " fetching " + u);
          fs.writeFileSync(d, Buffer.from(await r.arrayBuffer()));
        }).catch((e) => { console.error(e.message); process.exit(1); });
      ' "${url}" "${dest}"
    else
      if command -v apt-get >/dev/null 2>&1; then
        export DEBIAN_FRONTEND=noninteractive
        apt-get update -qq
        apt-get install -y -qq --no-install-recommends curl ca-certificates
        rm -rf /var/lib/apt/lists/*
      elif command -v apk >/dev/null 2>&1; then
        apk add --no-cache curl ca-certificates
      elif command -v dnf >/dev/null 2>&1; then
        dnf install -y curl ca-certificates
      else
        echo "kiroshi feature: curl or node is required to download Node.js ${NODEVERSION}." >&2
        exit 1
      fi
      curl -fsSL "${url}" -o "${dest}"
    fi
  }

  TMP_NODE="$(mktemp -d)"
  trap 'rm -rf "${TMP_NODE}"' EXIT
  TARBALL_NAME="node-v${NODEVERSION}-linux-${NODE_ARCH}.tar.gz"
  download_url "https://nodejs.org/dist/v${NODEVERSION}/SHASUMS256.txt" "${TMP_NODE}/SHASUMS256.txt"
  download_url "https://nodejs.org/dist/v${NODEVERSION}/${TARBALL_NAME}" "${TMP_NODE}/${TARBALL_NAME}"
  (cd "${TMP_NODE}" && grep "  ${TARBALL_NAME}$" SHASUMS256.txt | sha256sum -c -)
  mkdir -p "${KIROSHI_SHARE}/node"
  tar -xzf "${TMP_NODE}/${TARBALL_NAME}" --strip-components=1 -C "${KIROSHI_SHARE}/node"
  NODE_BIN="${KIROSHI_SHARE}/node/bin/node"
  rm -rf "${TMP_NODE}"
  trap - EXIT
  # Node.js 26 Linux binaries require libatomic.so.1, which older slim images such as node:24-bookworm-slim omit.
  if ! "${NODE_BIN}" -v >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends libatomic1 ca-certificates
      rm -rf /var/lib/apt/lists/*
    elif command -v apk >/dev/null 2>&1; then
      apk add --no-cache libatomic ca-certificates
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y libatomic ca-certificates
    fi
  fi
  "${NODE_BIN}" -v >/dev/null
fi

NODE_DIR="$(dirname "${NODE_BIN}")"
NPM_BIN="${NODE_DIR}/npm"
export PATH="${NODE_DIR}:${PATH}"

# Fetch or locate exact pinned @wyrd-company/kiroshi tarball and verify SHA-512 SRI if provided.
TMP_PKG="$(mktemp -d)"
trap 'rm -rf "${TMP_PKG}"' EXIT

if [[ "${VERSION}" == file://* ]]; then
  TARBALL="${VERSION#file://}"
  test -f "${TARBALL}"
elif [[ "${VERSION}" == /* && -f "${VERSION}" ]]; then
  TARBALL="${VERSION}"
else
  (cd "${TMP_PKG}" && "${NPM_BIN}" pack --registry="${NPMREGISTRY}" "@wyrd-company/kiroshi@${VERSION}" > "${TMP_PKG}/packed.txt")
  PACKED_NAME="$(tail -n 1 "${TMP_PKG}/packed.txt")"
  TARBALL="${TMP_PKG}/${PACKED_NAME}"
  test -f "${TARBALL}"
fi

if [ -n "${PACKAGEINTEGRITY}" ]; then
  "${NODE_BIN}" -e 'const fs=require("node:fs"),c=require("node:crypto"),[t,e]=process.argv.slice(1),a="sha512-"+c.createHash("sha512").update(fs.readFileSync(t)).digest("base64");if(a!==e){console.error("Package integrity mismatch: expected "+e+", got "+a);process.exit(1);}' "${TARBALL}" "${PACKAGEINTEGRITY}"
fi

# Install into a dedicated feature prefix so PATH and container Node versions stay clean.
INSTALL_PREFIX="${KIROSHI_SHARE}/pkg"
mkdir -p "${INSTALL_PREFIX}"
"${NPM_BIN}" install --global --prefix "${INSTALL_PREFIX}" --omit=dev --ignore-scripts --no-audit --no-fund --registry="${NPMREGISTRY}" "${TARBALL}"

# Wrap /usr/local/bin/{kiroshi,kiroshi-service} so they always invoke the compatible Node.js runtime
# even when the container's default PATH keeps an older project Node.js version.
for cmd in kiroshi kiroshi-service; do
  {
    printf '#!/usr/bin/env sh\n'
    printf 'exec %q %q "$@"\n' "${NODE_BIN}" "${INSTALL_PREFIX}/bin/${cmd}"
  } > "/usr/local/bin/${cmd}"
  chmod 0755 "/usr/local/bin/${cmd}"
done

rm -rf "${TMP_PKG}" /root/.npm
trap - EXIT

# Write Feature defaults into /etc/kiroshi/config.yml (system layer, below user YAML, --config,
# environment variables, and CLI flags) so user YAML files and configFile always win cleanly.
mkdir -p /etc/kiroshi
env \
  KIROSHI_STATE_DIR="${KIROSHI_STATE_DIR}" \
  INSTALL_PREFIX="${INSTALL_PREFIX}" \
  ROLE="${ROLE}" \
  PORT="${PORT}" \
  ORIGIN="${ORIGIN}" \
  CONTROLLERORIGIN="${CONTROLLERORIGIN}" \
  SERVERURL="${SERVERURL}" \
  OIDCISSUER="${OIDCISSUER}" \
  OIDCCLIENTID="${OIDCCLIENTID}" \
  OIDCCLIENTSECRETFILE="${OIDCCLIENTSECRETFILE}" \
  OIDCREDIRECTURI="${OIDCREDIRECTURI}" \
  OWNERS="${OWNERS}" \
  PAIRINGORIGINS="${PAIRINGORIGINS}" \
  CACERT="${CACERT}" \
  ENROLLCODEFILE="${ENROLLCODEFILE}" \
  READYTIMEOUTMS="${READYTIMEOUTMS}" \
  MAXRESTARTS="${MAXRESTARTS}" \
  "${NODE_BIN}" -e '
const fs = require("node:fs");
const env = process.env;
const role = env.ROLE || "combined";
const cfg = {
  role,
  state: env.KIROSHI_STATE_DIR || "/var/lib/kiroshi",
  supervisor: {
    "ready-timeout": `${env.READYTIMEOUTMS || "30000"}ms`,
    "max-restarts": Number(env.MAXRESTARTS || "5"),
  },
};
if (role === "agent") {
  const agent = {};
  if (env.CONTROLLERORIGIN) agent.controller = env.CONTROLLERORIGIN;
  if (env.SERVERURL) agent.server = env.SERVERURL;
  if (env.CACERT) agent["ca-cert"] = env.CACERT;
  if (env.ENROLLCODEFILE) agent["enroll-code"] = { file: env.ENROLLCODEFILE };
  if (Object.keys(agent).length > 0) cfg.agent = agent;
} else {
  const port = env.PORT || "3780";
  cfg.origin = env.ORIGIN || `http://127.0.0.1:${port}`;
  cfg.listen = `0.0.0.0:${port}`;
  if (env.OIDCISSUER) {
    const oidc = { issuer: env.OIDCISSUER };
    if (env.OIDCCLIENTID) oidc["client-id"] = env.OIDCCLIENTID;
    if (env.OIDCCLIENTSECRETFILE) oidc["client-secret"] = { file: env.OIDCCLIENTSECRETFILE };
    if (env.OIDCREDIRECTURI) oidc["redirect-uri"] = env.OIDCREDIRECTURI;
    cfg.oidc = oidc;
  }
  if (env.OWNERS) cfg.owners = JSON.parse(env.OWNERS);
  if (env.PAIRINGORIGINS) cfg["pairing-origins"] = JSON.parse(env.PAIRINGORIGINS);
  if (role === "combined" && env.OIDCISSUER && env.SERVERURL) {
    const agent = { server: env.SERVERURL };
    if (env.ENROLLCODEFILE) agent["enroll-code"] = { file: env.ENROLLCODEFILE };
    cfg.agent = agent;
  }
}
const { createRequire } = require("node:module");
const pkgRequire = createRequire(env.INSTALL_PREFIX + "/lib/node_modules/@wyrd-company/kiroshi/package.json");
const { stringify } = pkgRequire("yaml");
fs.writeFileSync("/etc/kiroshi/config.yml", stringify(cfg), { mode: 0o644 });
'

# Write non-secret Feature runtime metadata for post-start.sh.
# Do NOT assign KIROSHI_STATE here: /etc/kiroshi/config.yml provides the system default so
# caller KIROSHI_STATE env vars and user YAML files follow normal precedence.
{
  printf 'KIROSHI_NODE_BIN=%q\n' "${NODE_BIN}"
  printf 'KIROSHI_BIN=%q\n' "${INSTALL_PREFIX}/bin/kiroshi-service"
  printf 'KIROSHI_FEATURE_CONFIG_FILE=%q\n' "${CONFIGFILE}"
  printf 'KIROSHI_FEATURE_SERVER_URL=%q\n' "${SERVERURL}"
  printf 'KIROSHI_FEATURE_ENROLL_CODE_FILE=%q\n' "${ENROLLCODEFILE}"
} > "${KIROSHI_SHARE}/config.env"
chmod 0644 "${KIROSHI_SHARE}/config.env"

install -m 0755 "${FEATURE_DIR}/post-start.sh" "${KIROSHI_SHARE}/post-start.sh"
install -m 0755 "${FEATURE_DIR}/stop.sh" "${KIROSHI_SHARE}/stop.sh"
install -m 0755 "${FEATURE_DIR}/status.sh" "${KIROSHI_SHARE}/status.sh"

# Prepare persistent state directory owned by the development user so the named volume inherits it.
mkdir -p "${KIROSHI_STATE_DIR}"
if id -u "${REMOTE_USER}" >/dev/null 2>&1; then
  REMOTE_UID="$(id -u "${REMOTE_USER}")"
  REMOTE_GID="$(id -g "${REMOTE_USER}")"
  chown "${REMOTE_UID}:${REMOTE_GID}" "${KIROSHI_STATE_DIR}"
fi
chmod 0700 "${KIROSHI_STATE_DIR}"
