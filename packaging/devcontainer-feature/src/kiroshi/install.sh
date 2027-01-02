#!/usr/bin/env bash
# Build-time install script for the Kiroshi Dev Container Feature
# (ghcr.io/wyrd-company/kiroshi-features/kiroshi).
#
# Installs Kiroshi with kiroshi-update, which can replace it later without a rebuild, and registers it
# as an s6-overlay service. An Agent is installed in /opt/kiroshi, which no mount over the home hides,
# and anything else in the service user's home.
set -euo pipefail

feature_dir="$(cd "$(dirname "$0")" && pwd)"
lib_dir=/usr/local/lib/kiroshi
state_dir=/var/lib/kiroshi

log() { echo "[kiroshi] $*"; }
err() {
    echo "[kiroshi] ERROR: $*" >&2
    exit 1
}

pick_service_user() {
    local requested="$1" candidate
    if [ -n "${requested}" ] && [ "${requested}" != automatic ] && [ "${requested}" != auto ]; then
        id -u "${requested}" >/dev/null 2>&1 || err "Requested service user '${requested}' does not exist."
        id -un "${requested}"
        return
    fi
    for candidate in "${_REMOTE_USER:-}" "${_CONTAINER_USER:-}" vscode root; do
        if [ -n "${candidate}" ] && id -u "${candidate}" >/dev/null 2>&1; then
            id -un "${candidate}"
            return
        fi
    done
    err "Unable to resolve a service user."
}

[ "$(id -u)" -eq 0 ] || err "This Feature must run as root."
[ -r /etc/os-release ] || err "Unable to detect Linux distribution."
# shellcheck disable=SC1091
distribution="$(. /etc/os-release && echo "${ID:-} ${ID_LIKE:-}")"
case "${distribution}" in
    *debian*|*ubuntu*) ;;
    *) err "This Feature supports Debian/Ubuntu-based images only." ;;
esac
for required_path in /init /command/s6-rc /etc/s6-overlay/s6-rc.d /etc/s6-overlay/user-bundles.d/user/contents.d; do
    [ -e "${required_path}" ] \
        || err "This Feature requires an s6-overlay 3 image with /init as PID 1, such as ghcr.io/wyrd-company/devcontainers/base."
done
case "$(uname -m)" in
    x86_64|amd64|aarch64|arm64) ;;
    *) err "Unsupported architecture: $(uname -m)." ;;
esac

role="${ROLE:-combined}"
# An option the role does not use is ignored, whatever it holds. read_list reads two of them by name.
# shellcheck disable=SC2034
case "${role}" in
    combined) CONTROLLERORIGIN="" CACERT="" ;;
    controller) CONTROLLERORIGIN="" CACERT="" SERVERURL="" ;;
    agent) HOST="" PORT="" ORIGIN="" OWNERS="" PAIRINGORIGINS="" OIDCISSUER="" OIDCCLIENTID="" OIDCCLIENTSECRETFILE="" OIDCREDIRECTURI="" ;;
    *) err "Invalid role '${role}' (expected combined, controller, or agent)." ;;
esac
version="${VERSION:-latest}"
package_integrity="${PACKAGEINTEGRITY:-}"
npm_registry="${NPMREGISTRY:-https://registry.npmjs.org}"
node_version="${NODEVERSION:-26.15.1}"
config_file="${CONFIGFILE:-}"
host="${HOST:-127.0.0.1}"
port="${PORT:-3780}"
origin="${ORIGIN:-}"
dns_name="${DNSNAME:-}"
server_url="${SERVERURL:-http://127.0.0.1:3773}"

unsafe="[[:cntrl:]{}\"'\`\\\$]"
for option in VERSION PACKAGEINTEGRITY NPMREGISTRY NODEVERSION CONFIGFILE HOST ORIGIN DNSNAME CONTROLLERORIGIN \
    SERVERURL OIDCISSUER OIDCCLIENTID OIDCCLIENTSECRETFILE OIDCREDIRECTURI CACERT; do
    [[ ! "${!option:-}" =~ ${unsafe} ]] || err "${option} must not contain control characters, braces, quotes, backslashes, backticks, or dollar signs."
done
[[ "${version}" =~ ^(latest|v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$ ]] \
    || err "'${version}' is not 'latest' or an exact version such as 0.3.0."
# These checks catch a malformed value before anything is installed. Kiroshi judges the rest below.
port_number='([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])'
bare_origin='[Hh][Tt][Tt][Pp][Ss]?://(\[[0-9A-Fa-f:.]+\]|[^][:space:][:cntrl:][<>^|%"\/?#@:]+)'"(:(${port_number})?)?"
for option in ORIGIN CONTROLLERORIGIN; do
    [ -z "${!option:-}" ] || [[ "${!option}" =~ ^${bare_origin}/?$ ]] \
        || err "${option} must be an http or https origin without a path, such as https://kiroshi.example.lan."
done
for option in SERVERURL OIDCISSUER; do
    [ -z "${!option:-}" ] || [[ "${!option}" =~ ^${bare_origin}([/?#].*)?$ ]] || err "${option} must be an http or https URL."
done
[ -z "${OIDCREDIRECTURI:-}" ] || [[ "${OIDCREDIRECTURI}" =~ ^${bare_origin}/oauth/callback$ ]] \
    || err "OIDCREDIRECTURI must be an http or https URL that ends in /oauth/callback."
# The registry URL stays in the image, so it must not carry credentials.
[[ "${npm_registry}" =~ ^${bare_origin}(/[^?#]*)?$ ]] \
    || err "NPMREGISTRY must be an http or https URL without credentials or a query."

trim() {
    local value="$1"
    value="${value#"${value%%[![:space:]]*}"}"
    printf '%s' "${value%"${value##*[![:space:]]}"}"
}
# Reads a comma-separated list into the named array. A JSON array works too, with or without its
# quotes: the Dev Container CLI hands options over through a shell file and drops them. Items with
# commas, quotes or escapes belong in the user's own configuration.
read_list() {
    local option="$1" value item
    local -n list="$2"
    list=()
    value="${!option:-}"
    value="$(trim "${value//\\\//\/}")"
    if [[ "${value}" =~ ^\[(.*)\]$ ]]; then value="$(trim "${BASH_REMATCH[1]}")"; fi
    [ -n "${value}" ] || return 0
    while [ -n "${value}" ]; do
        item="$(trim "${value%%,*}")"
        if [[ "${item}" =~ ^\"(.*)\"$ ]]; then item="${BASH_REMATCH[1]}"; fi
        if [ -z "${item}" ] || [[ "${item}" =~ ${unsafe} ]] || [[ "${value}" =~ ,[[:space:]]*$ ]]; then
            err "${option} must be a comma-separated list, such as first,second."
        fi
        list+=("${item}")
        [[ "${value}" == *,* ]] || break
        value="${value#*,}"
    done
}
owners=() pairing_origins=()
read_list OWNERS owners
read_list PAIRINGORIGINS pairing_origins
for item in "${pairing_origins[@]}"; do
    [[ "${item}" =~ ^${bare_origin}/?$ ]] \
        || err "PAIRINGORIGINS must list http or https origins, such as https://t3.example.lan:3773."
done
[ -z "${package_integrity}" ] || [[ "${package_integrity}" =~ ^sha512-[A-Za-z0-9+/]{86}==$ ]] \
    || err "packageIntegrity must be a SHA-512 digest: sha512- and 88 base64 characters."
[ -z "${package_integrity}" ] || [ "${version}" != latest ] || err "packageIntegrity requires an exact version."
[[ "${node_version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || err "nodeVersion must be an exact version such as 26.15.1."
if ! [[ "${port}" =~ ^[0-9]{1,5}$ ]] || ! ((10#${port} >= 1 && 10#${port} <= 65535)); then
    err "port must be an integer from 1 to 65535."
fi
[[ "${host}" =~ ^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])$ ]] || err "host must be an address or host name, with IPv6 in brackets."
[ "${host}" != localhost ] || host=127.0.0.1
if [ -n "${dns_name}" ]; then
    [ "${role}" != agent ] || err "dnsName requires the combined or controller role; an Agent serves no web interface."
    [ "${#dns_name}" -le 253 ] || err "dnsName exceeds the 253-character DNS limit."
    IFS=. read -r -a dns_labels <<<"${dns_name}"
    [ "${#dns_labels[@]}" -ge 2 ] || err "dnsName must be a fully qualified DNS name."
    for label in "${dns_labels[@]}"; do
        [[ "${label}" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] || err "dnsName contains an invalid DNS label: '${label}'."
    done
    case "${host}" in
        127.0.0.1|0.0.0.0) ;;
        *) err "dnsName requires host to be 127.0.0.1, localhost, or 0.0.0.0." ;;
    esac
    [ -d /etc/caddy/conf.d ] || err "dnsName requires the Caddy Feature and its /etc/caddy/conf.d directory."
    [ -d /etc/caddy/required-hosts.d ] || err "dnsName requires a Caddy Feature version with DNS readiness support."
    # Kiroshi answers only the host of its origin, so any other one would leave the Caddy site refused.
    origin="${origin:-https://${dns_name}}"
    [[ "${origin,,}" =~ ^https://"${dns_name,,}"(:443)?/?$ ]] \
        || err "With dnsName, origin must be https://${dns_name}. Leave origin out to get that."
fi
origin="${origin:-http://127.0.0.1:${port}}"
if [ "${role}" = combined ]; then
    [[ ! "${server_url}" =~ ^[Hh][Tt][Tt][Pp]://(localhost|127\.0\.0\.1|\[::1\]):0*$((10#${port}))([/?#]|$) ]] \
        || err "serverUrl must name the T3 Code server, not Kiroshi itself, which uses port ${port}."
fi

service_user="$(pick_service_user "${SERVICEUSER:-automatic}")"
service_group="$(id -gn "${service_user}")"
service_home="$(getent passwd "${service_user}" | cut -d: -f6)"
[ -n "${service_home}" ] || err "Unable to resolve the home directory for ${service_user}."

as_service_user() {
    if [ "${service_user}" = root ]; then
        "$@"
    else
        runuser --user "${service_user}" -- env HOME="${service_home}" USER="${service_user}" "$@"
    fi
}

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
# Node.js 26 needs libatomic, which slim images omit.
apt-get install -y --no-install-recommends ca-certificates curl jq libatomic1 procps util-linux
# kiroshi-update restarts the service through sudo.
if [ "${service_user}" != root ] && ! command -v visudo >/dev/null 2>&1; then
    apt-get install -y --no-install-recommends sudo
fi

if [ "${role}" = agent ]; then install_root=/opt/kiroshi; else install_root="${service_home}/.local/share/kiroshi"; fi

install -d -m 0755 "${lib_dir}"
{
    printf 'KIROSHI_SERVICE_USER=%q\n' "${service_user}"
    printf 'KIROSHI_SERVICE_HOME=%q\n' "${service_home}"
    printf 'KIROSHI_NPM_REGISTRY=%q\n' "${npm_registry}"
    printf 'KIROSHI_NODE_VERSION=%q\n' "${node_version}"
    printf 'KIROSHI_INSTALL_ROOT=%q\n' "${install_root}"
    printf 'KIROSHI_INSTALL_ROLE=%q\n' "${role}"
    printf 'KIROSHI_REQUESTED_VERSION=%q\n' "${version}"
    # What the scripts of this Feature can do. An Agent lets the Controller update it only with both.
    printf 'KIROSHI_UPDATER_CAPABILITIES=handoff-v1,remote-update-v1\n'
    printf 'KIROSHI_FEATURE_ROLE=%q\n' "${role}"
    printf 'KIROSHI_FEATURE_CONFIG_FILE=%q\n' "${config_file}"
    printf 'KIROSHI_FEATURE_SERVER_URL=%q\n' "${server_url}"
    printf 'KIROSHI_FEATURE_LISTEN=%q\n' "${dns_name:+${host}:${port}}"
    printf 'KIROSHI_FEATURE_ORIGIN=%q\n' "${dns_name:+${origin}}"
} >"${lib_dir}/config.env"
chmod 0644 "${lib_dir}/config.env"
install -m 0755 "${feature_dir}/kiroshi-update" "${feature_dir}/kiroshi-service" /usr/local/bin/
install -m 0644 "${feature_dir}/launcher.mjs" "${lib_dir}/launcher.mjs"

install_parents=("${service_home}/.local" "${service_home}/.local/share")
[ "${role}" != agent ] || install_parents=("${install_root}")
for dir in "${install_parents[@]}"; do
    [ -d "${dir}" ] || install -d -m 0755 -o "${service_user}" -g "${service_group}" "${dir}"
done
as_service_user env KIROSHI_PACKAGE_INTEGRITY="${package_integrity}" /usr/local/bin/kiroshi-update --no-restart "${version}"

printf 'KIROSHI_IMAGE_VERSION=%q\n' "$(basename "$(readlink "${install_root}/current")")" >>"${lib_dir}/config.env"

printf -v quoted_current '%q' "${install_root}/current"
cat >/usr/local/bin/kiroshi <<LAUNCHER
#!/bin/sh
exec ${quoted_current}/node ${quoted_current}/bin/kiroshi "\$@"
LAUNCHER
chmod 0755 /usr/local/bin/kiroshi

# The options become Kiroshi's system configuration, the lowest layer, so a user's YAML, configFile,
# and KIROSHI_* variables override them. JSON is valid YAML.
install -d -m 0755 /etc/kiroshi
json_array() { printf '%s\n' "$@" | jq -Rnc '[inputs | select(. != "")] | if . == [] then null else . end'; }
jq -n \
    --arg role "${role}" --arg state "${state_dir}" --arg listen "${host}:${port}" --arg origin "${origin}" \
    --arg controller "${CONTROLLERORIGIN:-}" --arg server "${server_url}" --arg ca "${CACERT:-}" \
    --arg issuer "${OIDCISSUER:-}" --arg client "${OIDCCLIENTID:-}" \
    --arg secret "${OIDCCLIENTSECRETFILE:-}" --arg redirect "${OIDCREDIRECTURI:-}" \
    --argjson owners "$(json_array "${owners[@]}")" --argjson pairing "$(json_array "${pairing_origins[@]}")" '
    def file: if . == "" then null else {file: .} end;
    def compact: with_entries(select(.value != null and .value != "" and .value != {}));
    {role: $role, state: $state}
    + if $role == "agent" then
        {agent: ({controller: $controller, server: $server, "ca-cert": $ca} | compact)}
      else
        {origin: $origin, listen: $listen, owners: $owners, "pairing-origins": $pairing}
        + if $issuer == "" then {} else
            {oidc: ({issuer: $issuer, "client-id": $client, "client-secret": ($secret | file), "redirect-uri": $redirect} | compact)}
            + if $role == "combined" then {agent: ({server: $server} | compact)} else {} end
          end
      end
    | compact' >/etc/kiroshi/config.yml
chmod 0644 /etc/kiroshi/config.yml

# The installed release checks its own rules, so a value it refuses fails the build and not the service.
probe="$(mktemp)"
trap 'rm -f "${probe}"' EXIT
check_options() {
    local refusal
    jq "$@" /etc/kiroshi/config.yml >"${probe}"
    chmod 0644 "${probe}"
    refusal="$(as_service_user env -i HOME="${service_home}" PATH="${PATH}" /usr/local/bin/kiroshi config validate --config "${probe}" 2>&1)" \
        || err "Kiroshi refuses these options: ${refusal//" [file (${probe})]"/}"
}
# The Controller, and sign-in for the options that need it, may come from the user's configuration
# later, so they get stand-in values here.
check_options 'if .role == "agent" then {agent: {controller: "https://controller.lan"}} * .
    elif .owners or .oidc or ."pairing-origins" then {oidc: {issuer: "https://idp.invalid", "client-id": "stand-in"}} * .
    else . end'
# In combined mode kiroshi-service adds serverUrl once sign-in is configured, which Kiroshi allows only
# on an HTTPS or loopback origin.
# shellcheck disable=SC2016
[ "${role}" != combined ] || check_options --arg server "${server_url}" \
    'if .origin | test("^(https:|http://(localhost|127(\\.[0-9]+){3}|\\[::1\\])(:|/|$))"; "i") then
        {oidc: {issuer: "https://idp.invalid", "client-id": "stand-in"}} * . * {agent: {server: $server}}
    else {role: "agent", state, agent: {controller: "https://controller.lan", server: $server}} end'

install -d -m 0700 -o "${service_user}" -g "${service_group}" "${state_dir}"

service_dir=/etc/s6-overlay/s6-rc.d/kiroshi
install -d -m 0755 "${service_dir}/dependencies.d"
printf 'longrun\n' >"${service_dir}/type"
touch "${service_dir}/dependencies.d/base"
if [ -d /etc/s6-overlay/s6-rc.d/ansible-setup ]; then
    touch "${service_dir}/dependencies.d/ansible-setup"
fi
printf -v quoted_user '%q' "${service_user}"
printf -v quoted_home '%q' "${service_home}"
# The Dev Container CLI can change the user's UID when it creates the container. The state volume keeps
# the UID of an earlier one, and an Agent's installation is outside the home, whose files the CLI hands
# over. Both trees belong to Kiroshi alone, so all of each is handed over, and a mount inside is refused.
# The service user must not influence what root does here:
# - s6 starts this script without the container's environment, which can name files and directories
#   that the user can write. Only the unprivileged side loads it, with with-contenv.
# - Root owns the state directory while it works inside, so the user cannot swap paths meanwhile. The
#   directory is handed over last, so an incomplete repair is repeated at the next start.
install_tree=""
[ "${role}" != agent ] || install_tree="hand_over ${install_root} 0755"
cat >"${service_dir}/run" <<RUN
#!/bin/bash -p
set -euo pipefail
PATH=/command:/usr/sbin:/usr/bin:/sbin:/bin
owner="\$(id -u ${quoted_user}):\$(id -g ${quoted_user})"
# The second argument is the mode the directory has afterwards.
hand_over() {
    [ -d "\$1" ] && [ ! -L "\$1" ] && [ "\$(stat -c %u:%g "\$1")" != "\${owner}" ] || return 0
    if chown root:root "\$1" && chmod 0700 "\$1" \\
        && ! awk -v tree="\$1/" 'index(\$5, tree) == 1 { found = 1 } END { exit !found }' /proc/self/mountinfo \\
        && find "\$1" -xdev -mindepth 1 -depth -execdir chown -h "\${owner}" {} +; then
        chmod "\$2" "\$1" && chown "\${owner}" "\$1"
    else
        echo "[kiroshi] ERROR: Unable to give \$1 to ${service_user}." >&2
        sleep 10
        exit 1
    fi
}
hand_over ${state_dir} 0700
${install_tree}
exec /command/s6-setuidgid ${quoted_user} /command/with-contenv env HOME=${quoted_home} USER=${quoted_user} /usr/local/bin/kiroshi-service
RUN
chmod 0755 "${service_dir}/run"
touch /etc/s6-overlay/user-bundles.d/user/contents.d/kiroshi

# kiroshi-update asks whether the service should run and restarts it with these two commands, and does
# everything else unprivileged.
if [ "${service_user}" != root ]; then
    printf '%s ALL=(root) NOPASSWD: /command/s6-svc -r /run/service/kiroshi, /command/s6-svstat -o wantedup /run/service/kiroshi\n' "${service_user}" >/etc/sudoers.d/kiroshi
    chmod 0440 /etc/sudoers.d/kiroshi
    visudo --check --file=/etc/sudoers.d/kiroshi >/dev/null
fi

if [ -n "${dns_name}" ]; then
    printf '%s {\n    reverse_proxy 127.0.0.1:%s\n}\n' "${dns_name}" "${port}" >/etc/caddy/conf.d/kiroshi.caddy
    printf '%s\n' "${dns_name}" >/etc/caddy/required-hosts.d/kiroshi.host
    chmod 0644 /etc/caddy/conf.d/kiroshi.caddy /etc/caddy/required-hosts.d/kiroshi.host
    log "Configured https://${dns_name} to proxy to Kiroshi on 127.0.0.1:${port}."
fi

rm -rf /var/lib/apt/lists/*
log "Installed $(as_service_user /usr/local/bin/kiroshi version) as an s6 service running as ${service_user}."
